import '../observability/bootstrap.ts';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { type generateAnswer, prepareEvidence, verifyAnswer } from './answer.ts';
import { traceStep } from '../observability/runtime.ts';
import type { RagChunk } from './split.ts';

type Evidence = ReturnType<typeof prepareEvidence>;
type Result =
  ReturnType<typeof verifyAnswer> | { status: 'preview'; answer: string; sources: Evidence['sources'] };
interface RagPorts {
  retrieve: (question: string, signal: AbortSignal) => Promise<RagChunk[]>;
  generate?: typeof generateAnswer;
}

const state = Annotation.Root({
  question: Annotation<string>(),
  evidence: Annotation<Evidence>(),
  draft: Annotation<string>(),
  result: Annotation<Result | null>(),
  steps: Annotation<string[]>({ reducer: (steps, next) => steps.concat(next), default: () => [] }),
});

export async function runRagGraph(question: string, ports: RagPorts, signal: AbortSignal) {
  return traceStep(
    'reading.rag',
    'chain',
    () => ({ question }),
    () => executeGraph(question, ports, signal),
    ({ status, answer, steps }) => ({ status, answer, steps }),
  );
}

async function executeGraph(question: string, { retrieve, generate }: RagPorts, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!question.trim()) throw new Error('请输入要查询的问题。');

  // 检索、生成和取消信号只在本轮闭包中可用，不写入图状态。
  const graph = new StateGraph(state)
    .addNode('retrieve', async ({ question }) => {
      signal.throwIfAborted();
      const evidence = await traceStep(
        'reading.rag.retrieve',
        'retriever',
        () => ({ query: question }),
        async () => prepareEvidence(question, await retrieve(question, signal)),
        ({ sources }) => ({
          documents: sources.map(({ text, ...metadata }) => ({
            type: 'Document',
            page_content: text,
            metadata,
          })),
        }),
      );
      signal.throwIfAborted();
      return { evidence, steps: ['retrieve'] };
    })
    .addNode('assess', ({ evidence }) =>
      traceStep(
        'reading.rag.assess',
        'chain',
        () => ({ count: evidence.sources.length }),
        async () => {
          signal.throwIfAborted();
          let result: Result | null = null;
          if (!evidence.sources.length) result = verifyAnswer(evidence, '');
          else if (!generate) result = { status: 'preview', answer: '', sources: evidence.sources };
          return { result, steps: ['assess'] };
        },
        ({ result }) => ({ next: result?.status ?? 'generate' }),
      ),
    )
    .addNode('generate', async ({ evidence }) => {
      signal.throwIfAborted();
      if (!generate) throw new Error('本轮未启用生成。');
      const draft = await traceStep(
        'reading.rag.generate',
        'chain',
        () => ({ count: evidence.sources.length }),
        () => generate(evidence, signal),
      );
      signal.throwIfAborted();
      return { draft, steps: ['generate'] };
    })
    .addNode('verify', ({ evidence, draft }) =>
      traceStep(
        'reading.rag.verify',
        'chain',
        () => ({ allowed: evidence.sources.map((s) => s.number) }),
        async () => {
          signal.throwIfAborted();
          return { result: verifyAnswer(evidence, draft), steps: ['verify'] };
        },
        ({ result }) => ({ status: result.status, answer: result.answer }),
      ),
    )
    .addEdge(START, 'retrieve')
    .addEdge('retrieve', 'assess')
    .addConditionalEdges('assess', ({ result }) => (result ? END : 'generate'), [END, 'generate'])
    .addEdge('generate', 'verify')
    .addEdge('verify', END)
    .compile({ name: 'reading.rag' });

  // 单向边保证最多生成一次。对外只返回终态，原始草稿始终留在图内。
  const { result, steps } = await graph.invoke({ question: question.trim() }, { signal, recursionLimit: 6 });
  signal.throwIfAborted();
  if (!result) throw new Error('问答流程缺少终态。');
  return { ...result, steps };
}
