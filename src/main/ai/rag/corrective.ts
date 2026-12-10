import '../observability/bootstrap.ts';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { prompt } from '../prompts/index.ts';
import { answerMessages, prepareEvidence, verifyAnswer } from './answer.ts';
import { gradeEvidence } from './evidence-grade.ts';
import { expansion, expansionMessages } from './query-graph.ts';
import { mockExpansion } from './query-fixtures.ts';
import { mockDraft, mockReflection } from './reflection.ts';
import type { RagChunk } from './split.ts';
import { limitsSchema, tokenLedger } from './token-budget.ts';

type Round = { hits: RagChunk[]; grade: ReturnType<typeof gradeEvidence>; end: number };
type Outcome = 'sufficient' | 'insufficient' | 'token_budget' | 'unverified' | 'verified';
type Evidence = ReturnType<typeof prepareEvidence>;
const verdict = z.strictObject({
  relevant: z.boolean(),
  grounded: z.boolean(),
  citationSupport: z.boolean(),
});
interface Ports {
  retrieve: (query: string, signal: AbortSignal) => Promise<RagChunk[]>;
  expand?: typeof mockExpansion;
  draft?: (input: Evidence, revision: boolean) => string;
  reflect?: typeof mockReflection;
}
const state = Annotation.Root({
  query: Annotation<string>(),
  hits: Annotation<RagChunk[]>(),
  retries: Annotation<number>(),
  best: Annotation<Round | null>(),
  draft: Annotation<string>(),
  status: Annotation<Outcome | null>(),
  revising: Annotation<boolean>(),
  seen: Annotation<string[]>(),
  pending: Annotation<string[] | null>(),
  steps: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
});

const normalize = (query: string) => query.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');

// 只在离线模拟中调用。本地检索是真实的，评测在检索结束后才读取标签。
export async function runCorrective(
  question: string,
  ports: Ports,
  signal: AbortSignal,
  limits: z.input<typeof limitsSchema> = {},
  retrievalOnly = false,
) {
  signal.throwIfAborted();
  const original = z.string().trim().min(1).max(1000).parse(question);
  const { maxRetries, tokenBudget } = limitsSchema.parse(limits);
  const ledger = tokenLedger(tokenBudget);
  const rounds: Round[] = [];
  const checks: z.infer<typeof verdict>[] = [];
  const graph = new StateGraph(state)
    .addNode('retrieve', async ({ query }) => {
      signal.throwIfAborted();
      const hits = await ports.retrieve(query, signal);
      signal.throwIfAborted();
      if (hits.length > 30) throw new Error('检索超出候选上限。');
      return { hits, steps: ['retrieve'] };
    })
    .addNode('grade', ({ hits, best, retries }) => {
      const grade = gradeEvidence(original, hits);
      const round = { hits, grade, end: Date.now() };
      rounds.push(round);
      const improved =
        !best ||
        grade.first > best.grade.first ||
        (grade.first === best.grade.first && grade.total > best.grade.total);
      const status = grade.sufficient
        ? retrievalOnly
          ? 'sufficient'
          : null
        : retries >= maxRetries
          ? 'insufficient'
          : null;
      return { best: improved ? round : best, status, steps: ['grade'] };
    })
    .addNode('rewrite', ({ pending, seen, retries }) => {
      signal.throwIfAborted();
      // 一次模拟扩展给出两个问法，第二次重检复用剩余变体。
      if (!pending) {
        const response = ledger.run(
          'rewrite',
          expansionMessages(original),
          () => (ports.expand ?? mockExpansion)(original) ?? null,
        );
        if (!response.ok) return { status: response.reason, steps: ['rewrite'] };
        if (!response.value) return { status: 'insufficient' as const, steps: ['no_fixture'] };
        const plan = expansion.parse(response.value);
        pending = [plan.rewrite, plan.alternative];
      }
      const next = pending.find((q) => !seen.includes(normalize(q)));
      if (!next) return { status: 'insufficient' as const, steps: ['no_new_query'] };
      return {
        query: next,
        pending,
        seen: [...seen, normalize(next)],
        retries: retries + 1,
        steps: ['rewrite'],
      };
    })
    .addNode('generate', ({ best, revising }) => {
      signal.throwIfAborted();
      if (!best?.grade.sufficient) throw new Error('证据不足，不能生成草稿。');
      const input = prepareEvidence(original, best.hits);
      const result = ledger.run('draft', answerMessages(input), () =>
        (ports.draft ?? mockDraft)(input, revising),
      );
      const steps = [revising ? 'revise' : 'draft'];
      return result.ok ? { draft: result.value, steps } : { status: result.reason, steps };
    })
    .addNode('reflect', ({ best, draft, retries }) => {
      signal.throwIfAborted();
      if (!best) throw new Error('缺失本轮证据。');
      const input = prepareEvidence(original, best.hits);
      const steps = ['reflect'];
      // 编号合法只是一道门槛。自检没有参考答案，只看到与生成相同的本轮证据。
      if (verifyAnswer(input, draft).status === 'answered') {
        const sources = input.sources.map(({ number, text }) => ({ number, text }));
        const messages = [
          { role: 'system', content: prompt('rag.reflect') },
          { role: 'user', content: JSON.stringify({ question: original, sources, draft }) },
        ];
        const result = ledger.run('reflect', messages, () => (ports.reflect ?? mockReflection)(input, draft));
        if (!result.ok) return { status: result.reason, draft: '', steps };
        const check = verdict.parse(result.value);
        checks.push(check);
        if (check.relevant && check.grounded && check.citationSupport)
          return { status: 'verified' as const, steps };
      }
      if (retries >= maxRetries || !draft || draft.trim() === '证据不足')
        return { status: 'unverified' as const, draft: '', steps };
      return { revising: true, retries: retries + 1, draft: '', steps };
    })
    .addEdge(START, 'retrieve')
    .addEdge('retrieve', 'grade')
    .addConditionalEdges(
      'grade',
      ({ status, best }) => (status ? END : best?.grade.sufficient ? 'generate' : 'rewrite'),
      [END, 'generate', 'rewrite'],
    )
    .addConditionalEdges('rewrite', ({ status }) => (status ? END : 'retrieve'), [END, 'retrieve'])
    .addConditionalEdges('generate', ({ status }) => (status ? END : 'reflect'), [END, 'reflect'])
    .addConditionalEdges('reflect', ({ status }) => (status ? END : 'generate'), [END, 'generate'])
    .compile({ name: 'reading.rag.corrective' });
  const final = await graph.invoke(
    {
      query: original,
      retries: 0,
      best: null,
      status: null,
      pending: null,
      seen: [normalize(original)],
      revising: false,
      draft: '',
    },
    { signal, recursionLimit: 16 },
  );
  signal.throwIfAborted();
  if (!final.status || !final.best) throw new Error('纠错流程缺少终态。');
  return {
    status: final.status,
    answer: final.status === 'verified' ? final.draft : null,
    steps: final.steps,
    retries: final.retries,
    tokens: ledger.report(),
    checks,
    rounds,
    best: final.best,
  };
}
