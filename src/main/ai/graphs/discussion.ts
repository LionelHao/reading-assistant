import '../observability/bootstrap.ts';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import type { Query } from '../../domain/reading.ts';
import type { AssistantMessage } from '../../types.ts';
import { complete, type AnswerRequest } from '../chains/answer.ts';
import { traceData } from '../observability/runtime.ts';
import { prepareDesktop, preparePortable, type Prepared } from './context.ts';
import type { DiscussionRun } from './ports.ts';
import { routeQuestion, type Route } from './routing.ts';
import { citationRepair, insufficient, missingGroups, rewrite, supplement } from './supplement.ts';
import { executeTools } from './tools.ts';

const state = Annotation.Root({
  question: Annotation<string>(),
  policy: Annotation<Route>(),
  prepared: Annotation<Prepared>(),
  response: Annotation<AssistantMessage>(),
  draft: Annotation<string>(),
  queries: Annotation<Query[]>(),
  followup: Annotation<AnswerRequest | null>(),
  phase: Annotation<'after_retrieval' | 'citation_gap' | 'after_supplement'>(),
  decision: Annotation<'tools' | 'rewrite' | 'repair' | 'finalize'>(),
});
const context = z.object({ run: z.custom<DiscussionRun>() });
type State = typeof state.State;
type Update = Partial<State>;
function node<Name extends string>(
  name: Name,
  work: (state: State, run: DiscussionRun) => Update | Promise<Update>,
) {
  return [
    name,
    async (input: State, config: { context?: z.infer<typeof context> }) => {
      if (!config.context) throw new Error('缺少本轮讨论上下文。');
      const { run } = config.context;
      run.signal.throwIfAborted();
      return run.tracing.stage('reading.graph', { node: name }, async () => {
        const update = await work(input, run);
        const { policy, decision } = update;
        if (policy) {
          traceData(() => ({
            inputs: { question: input.question },
            outputs: {
              route: policy.kind === 'desktop' ? policy.route : policy.kind,
              ...(policy.kind !== 'clarification' && { scope: policy.mode, limit: policy.limit }),
            },
          }));
        }
        if (decision) traceData(() => ({ outputs: { decision } }));
        return update;
      });
    },
  ] as const;
}

// Compile once. Acyclic edges cap each tool pass, rewrite and repair at one.
// Runtime ports never enter the graph's serializable channels or the renderer.
const graph = new StateGraph(state, { context })
  .addNode(
    ...node('route', async ({ question }, run) => {
      if (!question.trim() || question !== run.turn.question) throw new Error('讨论问题无效。');
      return { policy: await routeQuestion(run) };
    }),
  )
  .addNode(
    ...node('clarification', ({ policy }, run) => {
      if (policy.kind !== 'clarification') throw new Error('澄清路径无效。');
      run.turn.reply = policy.reply;
      return {};
    }),
  )
  .addNode(...node('portable', async ({ policy }, run) => ({ prepared: await preparePortable(run, policy) })))
  .addNode(
    ...node('desktop', async ({ policy }, run) => {
      if (policy.kind !== 'desktop') throw new Error('桌面检索路径无效。');
      return { prepared: await prepareDesktop(run, policy) };
    }),
  )
  .addNode(
    ...node('answer', async ({ prepared }, run) => {
      const response = await complete(run, 'answer', prepared.request);
      const draft =
        prepared.request.mode === 'buffer'
          ? response.content
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join('')
          : '';
      return { response, draft };
    }),
  )
  .addNode(
    ...node('assess', ({ policy, response, prepared, draft }, run) => {
      if (response.stopReason === 'toolUse') return { decision: 'tools' as const };
      if (prepared.request.mode === 'buffer' && insufficient(run, draft))
        return { decision: 'rewrite' as const };
      if (policy.kind === 'desktop' && policy.comparison && missingGroups(run).length)
        return { decision: 'repair' as const };
      return { decision: 'finalize' as const };
    }),
  )
  .addNode(
    ...node('tools', async ({ policy, prepared, response }, run) => {
      if (policy.kind !== 'desktop') throw new Error('当前检索路径不允许调用工具。');
      return {
        followup: await executeTools(run, policy, prepared, response),
        phase: 'after_retrieval' as const,
      };
    }),
  )
  .addNode(...node('rewrite', async (_, run) => ({ queries: await rewrite(run) })))
  .addNode(
    ...node('supplement', async ({ prepared, queries }, run) => ({
      followup: await supplement(run, prepared, queries),
      phase: 'after_supplement' as const,
    })),
  )
  .addNode(...node('repair', (_, run) => ({ followup: citationRepair(run), phase: 'citation_gap' as const })))
  .addNode(
    ...node('grounded_answer', async ({ followup, phase }, run) => {
      if (!followup) throw new Error('缺少补证请求。');
      return { response: await complete(run, phase, followup), draft: '' };
    }),
  )
  .addNode(
    ...node('finalize', ({ draft }, run) => {
      const { turn } = run;
      if (draft)
        turn.reply = /^需要补查原文[。.!！\s]*$/u.test(draft.trim())
          ? '当前找到的原文不足以回答这个问题。'
          : draft;
      if (!turn.reply.trim()) throw new Error('模型未返回可显示的回复。');
      return {};
    }),
  )
  .addEdge(START, 'route')
  .addConditionalEdges('route', (s) => s.policy.kind, ['clarification', 'portable', 'desktop'])
  .addEdge('clarification', END)
  .addEdge('portable', 'answer')
  .addEdge('desktop', 'answer')
  .addEdge('answer', 'assess')
  .addConditionalEdges('assess', (s) => s.decision, ['tools', 'rewrite', 'repair', 'finalize'])
  .addEdge('tools', 'grounded_answer')
  .addEdge('repair', 'grounded_answer')
  .addEdge('rewrite', 'supplement')
  .addConditionalEdges('supplement', (s) => (s.followup ? 'grounded_answer' : 'finalize'), [
    'grounded_answer',
    'finalize',
  ])
  .addEdge('grounded_answer', 'finalize')
  .addEdge('finalize', END)
  .compile({ name: 'reading.discussion' });

export async function runDiscussion(run: DiscussionRun) {
  // Cancellation is checked at every transition and propagated to IO. Let a pending
  // atomic publish settle before the application writes the terminal state.
  const result = await graph.invoke(
    { question: run.turn.question },
    { context: { run }, recursionLimit: 12 },
  );
  run.signal.throwIfAborted();
  return result.policy.kind === 'clarification' ? null : result.response;
}
