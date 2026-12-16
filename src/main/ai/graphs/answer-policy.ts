import { discussionRequest } from '../../domain/discussion-request.ts';
import { isInterviewLookup } from '../../domain/interview.ts';
import type { AnswerGoal, EvidencePlan } from '../../domain/reading.ts';
import { localCommands, permitsDiscussion, requestsProjectAdvice, retrievalBounds } from './intent-policy.ts';
import type { DiscussionRun } from './ports.ts';

export interface AnswerPolicy {
  goal: AnswerGoal;
  reasoning: boolean;
  requiresJudgment: boolean;
  limited: boolean;
}

/** Derive the evidence path from the authorized plan, never from a proposed goal. */
export function evidencePlan(run: DiscussionRun): EvidencePlan {
  const plan = run.retrievalPlan;
  if (plan?.clarification) return 'none';
  if (run.webIntent?.kind === 'search') return run.webIntent.onlyWeb ? 'web' : 'local_web';
  if (run.turn.action === 'recall') return 'local';
  if (plan?.discussion === 'reflect' && retrievalBounds(run).scope === 'selection') return 'selection';
  if (!plan?.queries?.length) return 'none';
  return plan.scope === 'selection' ? 'selection' : 'local';
}

/** An answer can discuss a constrained selection without acquiring any further
 * evidence rights. Extraction and verification remain strict by default. */
export function answerPolicy(run: DiscussionRun): AnswerPolicy {
  const plan = run.retrievalPlan;
  const bounds = retrievalBounds(run);
  const limited =
    bounds.omitHistory && !bounds.onlyWeb && (bounds.scope === 'selection' || bounds.scope === 'current');
  const strict: AnswerPolicy = { goal: 'fact', reasoning: false, requiresJudgment: false, limited };
  if (!run.companions || plan?.clarification) return strict;
  if (plan?.task) {
    const goal = plan.goal ?? 'fact';
    return {
      goal,
      reasoning: goal === 'mixed' || goal === 'discussion',
      requiresJudgment: plan.task.requiresJudgment,
      limited,
    };
  }
  const text = localCommands(run.turn.question);
  if (isInterviewLookup(text)) return strict;
  const request = discussionRequest(text);
  if (request.declined) return strict;
  const path = evidencePlan(run);
  // Searching for another book that makes a similar claim still requires
  // a source, even if the planner calls the similarity a discussion.
  if (path === 'local' && plan?.lookupTopic?.length)
    return request.judgment ? { goal: 'mixed', reasoning: true, requiresJudgment: true, limited } : strict;
  if (path === 'local' && plan?.scope === 'projects' && requestsProjectAdvice(run.turn.question))
    return { goal: 'mixed', reasoning: true, requiresJudgment: true, limited };
  const check = path === 'web' || path === 'local_web' || (path !== 'none' && request.check);
  if (request.judgment) {
    const goal = check || plan?.goal === 'mixed' ? 'mixed' : 'discussion';
    return { goal, reasoning: true, requiresJudgment: true, limited };
  }
  // Approved recollections use their own attribution contract. Their intent
  // may be inferred by the host without a planner call.
  const recall = run.turn.action === 'recall' && plan?.discussion === 'explore';
  if (recall) return { goal: 'discussion', reasoning: true, requiresJudgment: false, limited };
  if (plan?.goal === 'fact') return strict;
  if (plan?.goal === 'explain') return { ...strict, goal: 'explain' };
  // The planner can recognize indirect invitations, e.g. comparing tradeoffs.
  // A bare fact lookup cannot become an invitation through a model flag alone.
  if (
    plan?.goal === 'mixed' &&
    ((!check && !limited) ||
      /(?:分析|比较|权衡|谈谈).{0,10}(?:利弊|得失|取舍)|哪(?:种|个).{0,10}更(?:好|有道理|合适)|(?:再|并|请)给.{0,5}建议/u.test(
        text,
      ))
  )
    return { goal: 'mixed', reasoning: true, requiresJudgment: true, limited };
  if (
    (!check && plan?.goal === 'discussion' && (!limited || request.selectionDiscussion)) ||
    (plan?.discussion && permitsDiscussion(run, bounds))
  )
    return { goal: 'discussion', reasoning: true, requiresJudgment: false, limited };
  if (/解释|释义|解读|改写|什么意思/u.test(text)) return { ...strict, goal: 'explain' };
  return strict;
}
