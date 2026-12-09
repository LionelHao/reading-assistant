import { citationNumbers } from '../../../shared/citations.js';
import { recordBookLookups, serializeEvidence } from '../../domain/evidence.ts';
import type { Query } from '../../domain/reading.ts';
import { paraphraseTool, parseToolArguments } from '../../tools.ts';
import { complete, withEvidence } from '../chains/answer.ts';
import { traceStep } from '../observability/runtime.ts';
import { searchBook } from '../retrievers/reading.ts';
import type { Prepared } from './context.ts';
import type { DiscussionRun } from './ports.ts';
import { force } from './routing.ts';
import { toolInput } from './tools.ts';

export function insufficient(run: DiscussionRun, draft: string) {
  const cited = citationNumbers(draft);
  return (
    !run.turn.sources.some((s) => cited.has(s.number)) ||
    /需要补查原文|原文缺口|依据不足|(?:无法|没法)(?:按|根据)(?:本书|现有)?原文回答|(?:原文|片段|证据|材料).{0,10}(?:没有提到|未涉及|未找到)/u.test(
      draft,
    )
  );
}
export function missingGroups(run: DiscussionRun) {
  const cited = citationNumbers(run.turn.reply);
  return (run.turn.bookLookups ?? []).filter(
    (group) => group.sources.length && !group.sources.some((n) => cited.has(n)),
  );
}
export function citationRepair(run: DiscussionRun) {
  const groups = missingGroups(run);
  run.tracing.event('reading.supplement', { reason: 'missing_group_citations', groupCount: groups.length });
  const numbers = new Set(groups.flatMap((g) => g.sources));
  return withEvidence('discussion.citation_gap', [], {
    question: run.turn.question,
    groups,
    evidence: serializeEvidence(run.turn.sources.filter((s) => numbers.has(s.number))),
  });
}

export async function rewrite(run: DiscussionRun): Promise<Query[]> {
  run.tracing.event('reading.supplement', { reason: 'weak_book_evidence' });
  run.progress('原文候选不足，正在用教材术语重查本书…');
  const question = run.turn.question;
  try {
    const result = await complete(run, 'query_rewrite', {
      ...withEvidence('discussion.rewrite', [], { question, currentDocument: run.item.title }),
      tools: [paraphraseTool],
      choice: force(paraphraseTool.name),
      mode: 'ignore',
    });
    let selected: Query[] | undefined;
    for (const call of result.content) {
      if (call.type !== 'toolCall') continue;
      // Only the first matching rewrite can influence the subsequent retrieval.
      const allowed = call.name === paraphraseTool.name && !selected;
      const queries = await traceStep(
        allowed ? paraphraseTool.name : 'reading.tool.rejected',
        'tool',
        () => toolInput(call),
        async () => {
          if (!allowed) return null;
          const args = parseToolArguments(call, paraphraseTool);
          if (!args) return null;
          const distinct = new Set(args.queries.map((query) => query.trim()));
          distinct.delete('');
          distinct.delete(question.trim());
          return [...distinct].map((query) => ({ query }));
        },
        (queries) => ({ isError: queries === null, result: { queries: queries ?? [] } }),
      );
      if (allowed) selected = queries ?? [];
    }
    return selected ?? [];
  } catch {
    // An optional rewrite can fail without losing a completed draft.
    run.signal.throwIfAborted();
    return [];
  }
}

export async function supplement(run: DiscussionRun, prepared: Prepared, queries: Query[]) {
  const { turn, signal, tracing } = run;
  const groups = queries.length
    ? await searchBook(run, queries, 'supplement').catch(() => {
        signal.throwIfAborted();
        return [];
      })
    : [];
  const novel = groups.some((group) =>
    group.sources.some(
      (source) =>
        !turn.sources.some(
          (previous) =>
            previous.page === source.page &&
            previous.sourceStart === source.sourceStart &&
            previous.text === source.text,
        ),
    ),
  );
  tracing.event('reading.supplement_result', { hadNewEvidence: novel });
  if (!novel) return null;
  const lookups = recordBookLookups(turn, queries, groups);
  const numbers = new Set(lookups.flatMap((g) => g.sources));
  return withEvidence('discussion.locate', prepared.history, {
    ...prepared.input,
    evidence: serializeEvidence(
      turn.sources.filter((s) => numbers.has(s.number)),
      720,
    ),
  });
}
