import { addSources, serializeEvidence } from '../../domain/evidence.ts';
import type { Evidence } from '../../domain/reading.ts';
import { isSafePublicQuery } from '../../domain/web-intent.ts';
import { publicQueryGuards } from '../../domain/companion-turn.ts';
import { retrievalBounds } from './intent-policy.ts';
import { withEvidence, type AnswerRequest } from '../chains/answer.ts';
import { answerWithCitations, missingEvidenceNotice } from '../chains/cited-answer.ts';
import { traceStep } from '../observability/runtime.ts';
import { publicWebTool } from '../tools/registry.ts';
import type { Prepared } from './context.ts';
import type { DiscussionRun } from './ports.ts';
import type { Route } from './routing.ts';

export async function prepareWebAnswer(run: DiscussionRun, policy: Route, prepared?: Prepared) {
  const { publicWeb, signal, turn } = run;
  if (!publicWeb || policy.kind === 'clarification' || !policy.webQuery) throw new Error('本轮未授权联网。');
  const plan = run.retrievalPlan;
  // Recheck the same host boundary as the planner, including colloquial
  // selection limits that a web-only phrase cannot override.
  const bounds = retrievalBounds(run);
  const approved = run.companions?.approvedQuery;
  const confirmed = Boolean(
    approved &&
    turn.action === 'web' &&
    policy.kind === 'web_only' &&
    policy.webQuery === approved &&
    plan?.queries.length === 1 &&
    plan.queries[0].webQuery === approved,
  );
  if (
    !bounds.allowWeb ||
    (approved && !confirmed) ||
    turn.action === 'invite' ||
    run.item.id === run.selectionOnlyDocument ||
    (plan && (!plan.queries.length || plan.queries.length > 3 || plan.clarification))
  )
    throw new Error('本轮没有可执行的公开检索计划。');
  signal.throwIfAborted();
  const onlyWeb = bounds.onlyWeb || policy.kind === 'web_only';
  const candidateTurn = { ...turn, sources: onlyWeb ? [] : [...turn.sources] };
  const localIds = new Set(candidateTurn.sources.map((source) => source.number));
  const queries = plan?.queries ?? [{ aspect: turn.question, webQuery: policy.webQuery }];
  const aspects = queries.map(({ aspect }) => ({
    aspect,
    sources: (prepared?.aspectEvidence?.find((row) => row.aspect === aspect)?.sources ?? []).filter(
      (number) => localIds.has(number),
    ),
  }));
  const groups = new Map<string, { query: string; rows: number[] }>();
  const notes = new Set<string>();
  const contexts = run.companions
    ? publicQueryGuards(run.item.title, run.anchor.text, run.history, run.turn, run.companions)
    : [
        run.item.title.slice(0, 180),
        run.anchor.text?.slice(0, 1600),
        ...run.history
          .filter((entry) => entry.state === 'complete')
          .slice(-4)
          .flatMap((entry) => [entry.question.slice(0, 500), entry.reply.slice(0, 900)]),
      ];
  queries.forEach(({ webQuery }, index) => {
    if (!webQuery) return;
    const parsed = publicWebTool.parse({ query: webQuery });
    if (!parsed.success || !isSafePublicQuery(parsed.data.query, contexts, turn.question)) {
      notes.add('部分要点缺少可公开的搜索词。');
      return;
    }
    const key = parsed.data.query.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
    const group = groups.get(key);
    if (group) group.rows.push(index);
    else groups.set(key, { query: parsed.data.query, rows: [index] });
  });

  const budget = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  for (const { query, rows } of groups.values()) {
    signal.throwIfAborted();
    if (budget.aborted) {
      notes.add('本轮公开检索已到时限。');
      break;
    }
    const label = '第 ' + rows.map((row) => row + 1).join('、') + ' 项检索';
    try {
      if (!(await publicWeb.enabled())) {
        notes.add('桌面联网搜索已关闭。');
        break;
      }
      budget.throwIfAborted();
      run.progress('正在联网搜索并读取公开网页…');
      const found = await traceStep(
        publicWebTool.name,
        'tool',
        () => ({ query }),
        () => publicWeb.search(query, budget),
        (result) => ({ sourceCount: result.sources.length }),
      );
      signal.throwIfAborted();
      const web = found.sources.filter((source) => source.kind === 'web').slice(0, 2);
      if (found.note || !web.length) {
        const detail = found.note?.replace(/^(?:未取得可引用的网页正文|已保留 \d+ 页可引用正文)。/u, '');
        notes.add(label + (web.length ? '仅部分成功。' : '未取得正文。') + (detail ?? ''));
      }
      for (const source of web) {
        const copy = candidateTurn.sources.find(
          (existing) =>
            existing.kind === 'web' &&
            source.contentHash &&
            source.contentHash === existing.contentHash &&
            source.text === existing.text &&
            source.sourceStart === existing.sourceStart,
        );
        const numbered = copy ?? addSources(candidateTurn, [source])[0];
        for (const index of rows) {
          const numbers = aspects[index].sources;
          if (!numbers.includes(numbered.number)) numbers.push(numbered.number);
        }
      }
    } catch {
      signal.throwIfAborted();
      notes.add(budget.aborted ? '本轮公开检索已到时限。' : label + '未能完成。');
    }
  }
  signal.throwIfAborted();
  const evidence = candidateTurn.sources;
  const retainedCount = evidence.filter((source) => source.kind === 'web').length;
  run.tracing.event('reading.retrieval_result', { scope: 'web', retainedCount });
  const summary = retainedCount
    ? '本轮取得 ' + retainedCount + ' 条可引用的网页正文。'
    : '本轮没有找到可引用的公开网页正文。';
  const missingNotice = plan && aspects.length > 1 ? missingEvidenceNotice(aspects, turn.question) : '';
  const status = [summary, ...notes].join(' ');
  turn.searchNote = [turn.searchNote, status].filter(Boolean).join(' ');
  if (!evidence.length) {
    turn.reply = [status, missingNotice].filter(Boolean).join(' ');
    return { evidence };
  }
  const history = onlyWeb ? [] : (prepared?.request.messages.slice(1, -1) ?? []);
  const request = withEvidence('discussion.web_answer', history, {
    question: turn.question,
    ...(confirmed && run.companions?.previousAnswer && { previousAnswer: run.companions.previousAnswer }),
    searchNote: turn.searchNote,
    ...(plan && { aspectEvidence: aspects }),
    evidence: serializeEvidence(evidence, 1600),
  });
  return { evidence, request: { ...request, missingNotice } };
}

export function answerWithWebEvidence(
  run: DiscussionRun,
  request: AnswerRequest & { missingNotice?: string },
  evidence: Evidence[],
) {
  return answerWithCitations(run, request, evidence, 'web_answer', request.missingNotice);
}
