import { addSources } from '../../domain/evidence.ts';
import { withEvidence } from '../chains/answer.ts';
import { companionMessages } from './companion-context.ts';
import type { Prepared } from './context.ts';
import { limitsHistory } from './intent-policy.ts';
import type { DiscussionRun } from './ports.ts';

/** A direct question about an approved record does not need a second
 * collection search. Keep today's context within the original source scope. */
export function prepareRecall(run: DiscussionRun): Prepared {
  if (run.turn.action !== 'recall' || !run.recall?.explicit || !run.companions)
    throw new Error('本轮未获准回看讨论。');
  const limited = limitsHistory(run.turn.question);
  const input = {
    question: run.turn.question,
    ...(!limited && run.anchor.text && { selection: run.anchor.text }),
  };
  const history = limited ? [] : companionMessages(run, input);
  return { input, history, request: withEvidence('discussion.local_synthesis', history, input) };
}

/** The lookup result is never added to the planner, graph state or persisted
 * evidence. Only the answering partners see the structured excerpt. */
export function forLocalAnswer(run: DiscussionRun) {
  if (!run.recall) return { local: run, evidence: run.turn.sources };
  const { companions, turn, recall } = run;
  if (!companions || turn.action !== 'recall' || !recall.material.length || run.webIntent?.kind === 'search')
    throw new Error('过往讨论授权无效。');
  const evidence = [...turn.sources];
  const records = recall.material.map(({ record, source }) => {
    const [card] = addSources(turn, [source]);
    evidence.push({
      ...card,
      text: [record.date, record.question, ...record.replies.map((reply) => reply.text)].join('\n'),
    });
    return { ...record, number: card.number };
  });
  return { local: { ...run, companions: { ...companions, recall: records } }, evidence };
}
