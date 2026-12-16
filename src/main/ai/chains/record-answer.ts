import { discussionRecords, type DiscussionRecord } from '../../domain/discussion-records.ts';
import { classifyDelivery, deliveryCounts } from '../../domain/answer-units.ts';
import { normalized } from '../../domain/evidence.ts';
import { namedProjects, onlyProjectNames } from '../../domain/project-advice.ts';
import { unsupportedQuantity } from '../../domain/reasoning-quantities.ts';
import { shelfAttributionFailure } from '../../domain/shelf-topic.ts';
import type { Evidence } from '../../domain/reading.ts';
import type { DiscussionRun } from '../graphs/ports.ts';
import { complete, type AnswerRequest } from './answer.ts';
import { canReason, unsupportedDetail, type CompanionOutput } from './companion.ts';

function projectIdentity(source: Evidence) {
  return /^10-Projects\/[^/]+\//u.exec(source.path ?? '')?.[0] ?? source.path ?? source.document;
}

function checkReasoning(row: DiscussionRecord, output: CompanionOutput, basis: Evidence[]) {
  if (!output.reasoning) return 'not_verification';
  const { kind, text } = row;
  // A reference to an already established title is allowed. Keep checking
  // the rest of the sentence for ungrounded attributions.
  const title = shelfAttributionFailure(text, basis);
  if (title) return title;
  const label = kind === 'hypothesis' ? '假设' : kind === 'question' ? '追问' : '推论';
  if (!canReason(label, text.replace(/《[^《》]+》/gu, '该书'))) return 'unsupported_claim';
  const premises = [...output.readerContext, ...basis.map((s) => s.text)];
  for (const [quote] of normalized(text).matchAll(/“[^”]+”|「[^」]+」|『[^』]+』|"[^"]+"/gu)) {
    if (!premises.some((source) => normalized(source).includes(quote.slice(1, -1))))
      return 'unsupported_quote';
  }
  if (unsupportedQuantity(text, premises, true, output.recentReaderQuestions)) return 'unsupported_number';
}

// Only the text projected into this speaker's request can establish a quotation.
// The original card (with its full locator) is kept for persistence.
function checkRecord(
  row: DiscussionRecord,
  output: CompanionOutput,
  evidence: Evidence[],
  cited: Evidence[],
  basis: Evidence[],
  numbers: Set<number>,
) {
  const { kind, text, aspect } = row;
  const group = aspect === undefined ? undefined : output.aspects[aspect - 1];
  if (aspect !== undefined && !group) return 'aspect_mismatch';
  if (kind === 'gap') return output.checks.length > 1 && !group ? 'aspect_mismatch' : undefined;
  if (!output.attributed(text, numbers)) return 'recall_attribution';
  const fact = kind === 'fact' || kind === 'quote';
  const supporting = fact ? cited : basis;
  const projects = namedProjects(text, evidence);
  if (
    projects.length &&
    !projects.every((p) =>
      supporting.some((s) => s.kind === 'project' && projectIdentity(s) === projectIdentity(p)),
    )
  )
    return 'source_mismatch';
  if (projects.length && onlyProjectNames(text, projects)) return 'not_verification';
  if (!fact) return checkReasoning(row, output, basis);
  // A selected excerpt may be a separate basis for comparison, but can
  // never fill an unrelated book or project group.
  const grouped = cited.filter((s) => output.aspects.some((a) => a.sources.includes(s.number)));
  if (grouped.length && output.aspects.length > 1 && !group) return 'aspect_mismatch';
  if (group && (!grouped.length || grouped.some((s) => !group.sources.includes(s.number))))
    return 'aspect_mismatch';
  if (kind === 'quote') {
    if (cited.length !== 1 || !normalized(cited[0].text).includes(normalized(text)))
      return 'unsupported_quote';
  } else {
    if (cited.some((s) => s.kind === 'library')) {
      const title = shelfAttributionFailure(text, cited);
      if (title) return title;
    }
    const failure = unsupportedDetail(text, cited, true);
    if (failure) return failure;
  }
  if (
    unsupportedQuantity(
      text,
      cited.map((s) => s.text),
      false,
      [],
    )
  )
    return 'unsupported_number';
}

export async function answerRecords(
  run: DiscussionRun,
  request: AnswerRequest,
  evidence: Evidence[],
  phase: 'answer' | 'web_answer',
  missingNotice: string,
  output: CompanionOutput,
  observe: (reason: string, numbers?: ReadonlySet<number>) => void,
) {
  const { turn, signal } = run;
  const records = discussionRecords();
  const counts = deliveryCounts();
  const covered = new Set<number>();
  const gaps = new Set<number>();
  const facts = new Set<string>();
  const saved = new Set(turn.sources.map((s) => s.number));
  const excerpts = evidence.map((s) => ({ ...s, text: output.excerpts.get(s.number) ?? '' }));
  let buffer = '';
  let trailer = false;
  let malformed = false;
  function reject(reason: string, numbers?: Set<number>) {
    counts.rejected++;
    if (reason === 'stale_citation') counts.stale++;
    if (reason === 'invalid_record') malformed = true;
    observe(reason, numbers);
  }
  async function commit(line: string) {
    signal.throwIfAborted();
    if (!line.trim()) return;
    if (trailer) {
      output.offer('');
      reject('after_suggestion');
      return;
    }
    if (line.startsWith('【建议】')) {
      trailer = true;
      output.offer(line.slice(4).trim());
      observe('suggestion');
      return;
    }
    const parsed = records.read(line);
    if (!parsed.ok) {
      reject(parsed.reason);
      return;
    }
    const row = parsed.record;
    const resolved = output.resolve(row.sources.join(''));
    const numbers = new Set(row.sources.map((marker) => Number(marker.slice(3, -1))));
    const cited = excerpts.filter((s) => numbers.has(s.number));
    const basis = excerpts.filter((s) => row.basis.includes(s.number));
    let failure: string | undefined;
    if (resolved.invalid || cited.length !== numbers.size) failure = 'stale_citation';
    else if ([...numbers, ...row.basis].some((n) => !output.matches(n, evidence, turn.sources)))
      failure = 'source_mismatch';
    else if (row.kind === 'judgment' && facts.has(normalized(row.text))) failure = 'not_judgment';
    else failure = checkRecord(row, output, evidence, cited, basis, numbers);
    records.settle(row, !failure);
    if (failure) {
      reject(failure, numbers);
      return;
    }
    if (row.kind === 'gap') {
      gaps.add(row.aspect ?? (output.checks.length === 1 ? output.checks[0] : 0));
      observe('gap');
      return;
    }
    for (const source of evidence)
      if (numbers.has(source.number) && !saved.has(source.number)) {
        turn.sources.push(source);
        saved.add(source.number);
      }
    if (numbers.size) {
      facts.add(normalized(row.text));
      const target = row.aspect ?? 1;
      if (!output.aspects.length || output.aspects[target - 1]?.sources.some((n) => numbers.has(n)))
        covered.add(target);
    }
    if (row.kind === 'judgment') counts.judgments++;
    counts.accepted++;
    output.accept(numbers);
    const content = row.kind === 'quote' ? '“' + row.text + '”' : row.text;
    turn.reply += (turn.reply ? '\n\n' : '') + content + resolved.text;
    observe('accepted', numbers);
    await run.publish();
  }
  // No raw model text, incomplete record or exception detail reaches a frame.
  // Fully checked records survive cancellation of the remaining stream.
  const response = await complete(run, phase, { ...request, mode: 'buffer' }, async (delta) => {
    const lines = (buffer + delta).split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) await commit(line.trim());
    if (buffer.length > 12288) buffer = buffer.slice(0, 12289);
  });
  if (response.stopReason === 'stop') await commit(buffer.trim());
  else if (buffer.trim()) reject('incomplete');
  const uncovered = output.checks.filter((index) => !covered.has(index) && !gaps.has(index));
  const independentGap = gaps.size > 0 && output.checks.every((index) => gaps.has(index));
  const missingVerification =
    output.goal !== 'discussion' &&
    evidence.length > 0 &&
    (uncovered.length > 0 || (!covered.size && !independentGap && !missingNotice));
  const gap = Boolean(missingNotice) || gaps.size > 0 || (!evidence.length && output.goal !== 'discussion');
  const verifiedWebOffer =
    !output.reasoning &&
    !evidence.length &&
    response.stopReason === 'stop' &&
    output.proposal()?.kind === 'web';
  const outcome = classifyDelivery(counts, output, {
    gap,
    independentGap,
    missingVerification,
    verifiedWebOffer,
  });
  output.finish(outcome);
  const note = (text: string) => {
    turn.searchNote = [turn.searchNote, text].filter(Boolean).join(' ');
  };
  if (outcome.status === 'gap' || (gap && outcome.accepted && !missingVerification)) {
    const notice =
      missingNotice ||
      (outcome.accepted ? '部分要点仍缺少可核对的直接证据。' : '当前找到的原文不足以回答这个问题。');
    turn.reply += (turn.reply ? '\n\n' : '') + notice;
  }
  if (outcome.status === 'missing_verification') {
    const missing = uncovered.length ? '第 ' + uncovered.join('、') + ' 个核对项' : '核对项';
    note((counts.accepted ? '已保留通过校验的内容。' : '') + missing + '缺少有效出处。');
  }
  if (counts.rejected && (counts.accepted || outcome.status === 'gap')) note('部分内容未通过校验，已省略。');
  if (!counts.accepted && malformed) note('伙伴返回的回答格式不完整，未展示未核实内容。');
  return response;
}
