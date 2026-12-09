import '../observability/bootstrap.ts';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { type generateAnswer, prepareEvidence, verifyAnswer } from './answer.ts';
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

export async function runRagGraph(question: string, { retrieve, generate }: RagPorts, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!question.trim()) throw new Error('请输入要查询的问题。');

  // 检索、生成和取消信号只在本轮闭包中可用，不写入图状态。
  const graph = new StateGraph(state)
    .addNode('retrieve', async ({ question }) => {
      signal.throwIfAborted();
      const hits = await retrieve(question, signal);
      signal.throwIfAborted();
      return { evidence: prepareEvidence(question, hits), steps: ['retrieve'] };
    })
    .addNode('assess', ({ evidence }) => {
      signal.throwIfAborted();
      let result: Result | null = null;
      if (!evidence.sources.length) result = verifyAnswer(evidence, '');
      else if (!generate) result = { status: 'preview', answer: '', sources: evidence.sources };
      return { result, steps: ['assess'] };
    })
    .addNode('generate', async ({ evidence }) => {
      signal.throwIfAborted();
      if (!generate) throw new Error('本轮未启用生成。');
      const draft = await generate(evidence, signal);
      signal.throwIfAborted();
      return { draft, steps: ['generate'] };
    })
    .addNode('verify', ({ evidence, draft }) => {
      signal.throwIfAborted();
      return { result: verifyAnswer(evidence, draft), steps: ['verify'] };
    })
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
