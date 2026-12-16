import '../observability/bootstrap.ts';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { interviewAnswer } from '../../domain/interview.ts';
import type { Evidence, Query, RetrievalPlan } from '../../domain/reading.ts';
import type { AssistantMessage } from '../../types.ts';
import { answerWithCitations, missingEvidenceNotice } from '../chains/cited-answer.ts';
import { complete, type AnswerRequest } from '../chains/answer.ts';
import { traceData } from '../observability/runtime.ts';
import { prepareDesktop, preparePortable, type Prepared } from './context.ts';
import type { DiscussionRun } from './ports.ts';
import { routeQuestion, type Route } from './routing.ts';
import { citationRepair, insufficient, missingGroups, rewrite, supplement } from './supplement.ts';
import { prepareWebAnswer, answerWithWebEvidence } from './public-web.ts';
import { forLocalAnswer, prepareRecall } from './discussion-recall.ts';
import { interpretQuestion } from './intent-policy.ts';
import { executeTools } from './tools.ts';
import { answerWithCompanions, fixedReply } from './companions.ts';

const state = Annotation.Root({
  question: Annotation<string>(),
  planning: Annotation<boolean>(),
  reviewing: Annotation<boolean>(),
  recallOnly: Annotation<boolean>(),
  retrievalPlan: Annotation<RetrievalPlan>(),
  webIntent: Annotation<DiscussionRun['webIntent']>(),
  policy: Annotation<Route>(),
  prepared: Annotation<Prepared>(),
  webEvidence: Annotation<Evidence[]>(),
  response: Annotation<AssistantMessage>(),
  draft: Annotation<string>(),
  queries: Annotation<Query[]>(),
  followup: Annotation<(AnswerRequest & { missingNotice?: string }) | null>(),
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
      const run = input.retrievalPlan
        ? { ...config.context.run, retrievalPlan: input.retrievalPlan, webIntent: input.webIntent }
        : config.context.run;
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

function afterLocalContext({ policy }: State) {
  return policy.kind !== 'clarification' && policy.webQuery ? 'web_search' : 'answer';
}

// Compile once. Acyclic edges cap each tool pass, rewrite and repair at one.
// Runtime ports never enter the graph's serializable channels or the renderer.
const graph = new StateGraph(state, { context })
  .addNode(...node('interpret', (_, run) => interpretQuestion(run)))
  .addNode(
    ...node('recall', async (_, run) => ({
      prepared: prepareRecall(run),
      retrievalPlan: { scope: 'projects' as const, discussion: 'explore' as const, queries: [] },
    })),
  )
  .addNode(
    ...node('route', async ({ question }, run) => {
      if (!question.trim() || question !== run.turn.question) throw new Error('讨论问题无效。');
      return { policy: await routeQuestion(run) };
    }),
  )
  .addNode(
    ...node('clarification', ({ policy }, run) => {
      if (policy.kind !== 'clarification') throw new Error('澄清路径无效。');
      fixedReply(run, policy.reply);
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
    ...node('web_search', async ({ policy, prepared }, run) => {
      const { request, evidence } = await prepareWebAnswer(run, policy, prepared);
      if (run.companions && !request) fixedReply(run, run.turn.reply);
      return { webEvidence: evidence, followup: request ?? null };
    }),
  )
  .addNode(
    ...node('web_answer', async ({ followup, webEvidence }, run) => {
      if (!followup) throw new Error('缺少联网回答上下文。');
      if (run.companions)
        return {
          response: await answerWithCompanions(run, {
            request: followup,
            evidence: webEvidence,
            web: true,
            missingNotice: followup.missingNotice,
          }),
        };
      return { response: await answerWithWebEvidence(run, followup, webEvidence) };
    }),
  )
  .addNode(
    ...node('answer', async ({ prepared }, run) => {
      if (prepared.aspectEvidence || run.companions) {
        // One local request for existing questions can quote the ranked originals directly.
        // Never regenerate them or present the reader's selection as a retrieved question.
        if (prepared.aspectEvidence?.length === 1 && run.retrievalPlan) {
          const [aspect] = prepared.aspectEvidence;
          const originals = interviewAnswer(
            run.retrievalPlan.localQuestion ?? run.turn.question,
            run.turn.sources.filter((source) => aspect.sources.includes(source.number)),
          );
          if (originals) {
            run.signal.throwIfAborted();
            fixedReply(run, originals);
            await run.publish();
            return { draft: '' };
          }
        }
        const missingNotice = missingEvidenceNotice(prepared.aspectEvidence ?? [], run.turn.question);
        if (run.companions) {
          const { local, evidence } = forLocalAnswer(run);
          return {
            response: await answerWithCompanions(local, {
              request: prepared.request,
              evidence,
              missingNotice,
            }),
            draft: '',
          };
        }
        const response = await answerWithCitations(
          run,
          prepared.request,
          run.turn.sources,
          'answer',
          missingNotice,
        );
        return { response, draft: '' };
      }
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
      if (!turn.reply.trim() && !turn.speeches?.some((s) => s.state === 'failed'))
        throw new Error('模型未返回可显示的回复。');
      return {};
    }),
  )
  .addConditionalEdges(START, (s) => (s.reviewing ? 'recall' : s.planning ? 'interpret' : 'route'), [
    'recall',
    'interpret',
    'route',
  ])
  .addConditionalEdges('interpret', (s) => (s.recallOnly ? 'recall' : 'route'), ['recall', 'route'])
  .addEdge('recall', 'answer')
  .addConditionalEdges('route', (s) => s.policy.kind, {
    clarification: 'clarification',
    portable: 'portable',
    desktop: 'desktop',
    web_only: 'web_search',
  })
  .addEdge('clarification', END)
  .addConditionalEdges('portable', afterLocalContext, ['web_search', 'answer'])
  .addConditionalEdges('desktop', afterLocalContext, ['web_search', 'answer'])
  .addConditionalEdges('web_search', (s) => (s.followup ? 'web_answer' : 'finalize'), [
    'web_answer',
    'finalize',
  ])
  .addEdge('web_answer', 'finalize')
  .addConditionalEdges('answer', (s) => (s.retrievalPlan ? 'finalize' : 'assess'), ['finalize', 'assess'])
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
    {
      question: run.turn.question,
      planning: Boolean(run.planIntent),
      reviewing: Boolean(run.companions?.reflection && run.recall?.explicit),
      recallOnly: Boolean(run.recall?.explicit),
    },
    { context: { run }, recursionLimit: 12 },
  );
  run.signal.throwIfAborted();
  return result.response ?? null;
}
