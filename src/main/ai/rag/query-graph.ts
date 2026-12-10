import '../observability/bootstrap.ts';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { prompt } from '../prompts/index.ts';
import { mockExpansion } from './query-fixtures.ts';
import { MultiQueryRetriever } from './retriever.ts';
import type { RagChunk } from './split.ts';

export const queryStrategies = ['original', 'rewrite', 'multi', 'hyde', 'auto'] as const;
export const queryMode = z.enum(queryStrategies);
export type QueryMode = z.infer<typeof queryMode>;
type Route = Exclude<QueryMode, 'auto'>;
const text = z.string().trim().min(1).max(1000);
export const expansion = z.strictObject({ rewrite: text, alternative: text, hypothetical: text });
type Expansion = z.infer<typeof expansion>;

export function expansionMessages(question: string) {
  return [
    { role: 'system', content: prompt('rag.expand') },
    { role: 'user', content: JSON.stringify({ question }) },
  ] as const;
}

type Expand = (messages: ReturnType<typeof expansionMessages>, signal: AbortSignal) => Promise<unknown>;
type Retrieve = (query: string, denseText?: string) => Promise<RagChunk[]>;

const simulate: Expand = async ([, user]) => {
  const { question } = z.strictObject({ question: text }).parse(JSON.parse(user.content));
  return mockExpansion(question);
};

const state = Annotation.Root({
  question: Annotation<string>(),
  route: Annotation<Route>(),
  plan: Annotation<Expansion | null>(),
  hits: Annotation<RagChunk[]>(),
  steps: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
});

// 只读原问题。教学启发式规则不看检索结果、评测标注或文档路径。
export function pickRoute(question: string, mode: QueryMode): Route {
  if (mode !== 'auto') return mode;
  return /[a-zA-Z][a-zA-Z0-9]*_[a-zA-Z0-9_]+/.test(question) ? 'original' : 'multi';
}

export async function runQueryGraph(
  question: string,
  mode: QueryMode,
  retrieve: Retrieve,
  signal: AbortSignal,
  expand: Expand = simulate,
) {
  signal.throwIfAborted();
  const input = text.parse(question);
  const strategy = queryMode.parse(mode);
  let queries = 0;
  const search = async (query: string, denseText?: string) => {
    signal.throwIfAborted();
    if (++queries > 3) throw new Error('超过本轮查询预算。');
    const hits = await retrieve(query, denseText);
    signal.throwIfAborted();
    return hits;
  };
  const graph = new StateGraph(state)
    .addNode('decide', ({ question }) => ({ route: pickRoute(question, strategy), steps: ['decide'] }))
    .addNode('expand', async ({ question }) => {
      signal.throwIfAborted();
      const raw = await expand(expansionMessages(question), signal);
      signal.throwIfAborted();
      if (raw === undefined && strategy === 'auto' && expand === simulate)
        return { route: 'original' as const, plan: null, steps: ['no_fixture'] };
      const result = expansion.safeParse(raw);
      if (!result.success) throw new Error('缺少有效的模拟扩展，请检查 query-fixtures.ts。');
      return { plan: result.data, steps: ['expand'] };
    })
    .addNode('retrieve', async ({ question, route, plan }) => {
      if (route === 'original') return { hits: await search(question), steps: ['original'] };
      if (!plan) throw new Error('缺少查询计划。');
      if (route === 'rewrite') return { hits: await search(plan.rewrite), steps: ['rewrite'] };
      if (route === 'hyde') return { hits: await search(question, plan.hypothetical), steps: ['hyde'] };
      const multi = new MultiQueryRetriever(search, [plan.rewrite, plan.alternative], signal);
      return { hits: await multi.invoke(question, { signal }), steps: ['multi'] };
    })
    .addEdge(START, 'decide')
    .addConditionalEdges('decide', ({ route }) => (route === 'original' ? 'retrieve' : 'expand'), [
      'retrieve',
      'expand',
    ])
    .addEdge('expand', 'retrieve')
    .addEdge('retrieve', END)
    .compile({ name: 'reading.rag.query' });
  const { hits, steps, route } = await graph.invoke({ question: input }, { signal, recursionLimit: 5 });
  signal.throwIfAborted();
  // 只返回检索到的真实片段。假设段落与改写不参与引用和生成。
  return { hits, steps, route, queries };
}
