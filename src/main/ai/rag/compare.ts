import '../observability/bootstrap.ts';
import type { DatabaseSync } from 'node:sqlite';
import { runCorrective } from './corrective.ts';
import { generateAnswer } from './answer.ts';
import { ragDataset, type Example } from './dataset.ts';
import { runRagGraph } from './graph.ts';
import { judgeAnswer, type Verdict } from './judge.ts';
import { rerank, type PairScorer } from './rerank.ts';
import { queryStrategies, type QueryMode } from './query-graph.ts';
import { queryRetrieval } from './query-retrieval.ts';
import { ProjectRetriever } from './retriever.ts';
import type { RagChunk } from './split.ts';
import type { VectorModel } from './store.ts';

export const strategies = ['keyword', 'vector', 'hybrid'] as const;
export const pairedStrategies = ['rrf30', 'reranked'] as const;
export { queryStrategies };
export const correctiveStrategies = ['baseline', 'corrected'] as const;
export type ExperimentMode = boolean | 'queries' | 'corrective';
export function experimentStrategies(mode: ExperimentMode) {
  if (mode === 'corrective') return correctiveStrategies;
  if (mode === 'queries') return queryStrategies;
  return mode ? pairedStrategies : strategies;
}
export type Strategy =
  | (typeof strategies)[number]
  | (typeof pairedStrategies)[number]
  | QueryMode
  | (typeof correctiveStrategies)[number];
export const callBudget = ragDataset.length * strategies.length * 2;

export interface Measurement {
  id: Example['id'];
  strategy: Strategy;
  rank: number | null;
  phraseRank: number | null;
  queries?: number;
  pool?: { size: number; rank: number | null };
  start: number;
  end: number;
  assessment?:
    { status: 'answered'; answer: string; verdict: Verdict } | { status: 'invalid' | 'insufficient' };
}

interface Trial extends Measurement {
  hits: RagChunk[];
}

export function retrievalScores(rank: number | null) {
  if (rank !== null && (!Number.isInteger(rank) || rank < 1 || rank > 5)) throw new Error('无效的前五名次。');
  return {
    hit_at_1: Number(rank === 1),
    hit_at_5: Number(rank !== null),
    rr_at_5: rank === null ? 0 : 1 / rank,
  };
}

export function scores({ rank, phraseRank, assessment, pool }: Measurement) {
  const result: Record<string, number> = retrievalScores(rank);
  result.phrase_at_5 = retrievalScores(phraseRank).hit_at_5;
  if (pool) result.hit_at_30 = Number(pool.rank !== null);
  if (assessment) result.answered = Number(assessment.status === 'answered');
  if (assessment?.status === 'answered') {
    const { correctness, groundedness, citationSupport } = assessment.verdict;
    result.correctness = Number(correctness);
    result.groundedness = Number(groundedness);
    result.citation_support = Number(citationSupport);
  }
  return result;
}

export function checkMatrix(rows: Measurement[], mode: ExperimentMode = false) {
  const expected = experimentStrategies(mode);
  if (
    rows.length !== ragDataset.length * expected.length ||
    rows.some((row) => Boolean(row.assessment) !== Boolean(rows[0].assessment)) ||
    expected.some((strategy) =>
      ragDataset.some(
        (example) => rows.filter((row) => row.strategy === strategy && row.id === example.id).length !== 1,
      ),
    )
  ) {
    throw new Error('评测不完整或重复，请核对题目、策略与评分状态。');
  }
  if (!mode) return;
  if (mode === 'queries' || mode === 'corrective') {
    for (const { strategy, assessment, queries, pool, rank } of rows) {
      const limit = strategy === 'multi' || strategy === 'auto' || strategy === 'corrected' ? 3 : 1;
      if (
        assessment ||
        queries === undefined ||
        !Number.isInteger(queries) ||
        queries < 1 ||
        queries > limit ||
        !pool ||
        !Number.isInteger(pool.size) ||
        pool.size < 0 ||
        pool.size > 30 ||
        (pool.rank !== null && (!Number.isInteger(pool.rank) || pool.rank < 1 || pool.rank > pool.size)) ||
        rank !== (pool.rank !== null && pool.rank <= 5 ? pool.rank : null)
      )
        throw new Error('查询实验需要完整的候选名次和检索次数，禁止混入评审。');
    }
    return;
  }
  for (const { id } of ragDataset) {
    const [before, after] = pairedStrategies.map((strategy) =>
      rows.find((r) => r.id === id && r.strategy === strategy),
    );
    const pool = before?.pool;
    if (
      !pool ||
      !after?.pool ||
      before.assessment ||
      after.assessment ||
      !Number.isInteger(pool.size) ||
      pool.size < 0 ||
      pool.size > 30 ||
      (pool.rank !== null && (!Number.isInteger(pool.rank) || pool.rank < 1 || pool.rank > pool.size)) ||
      after.pool.size !== pool.size ||
      after.pool.rank !== pool.rank ||
      before.rank !== (pool.rank !== null && pool.rank <= 5 ? pool.rank : null) ||
      (after.rank !== null && (pool.rank === null || after.rank > pool.size))
    ) {
      throw new Error('重排对照需要相同的候选池和纯检索结果。');
    }
  }
}

export function summarize(rows: Measurement[]) {
  const totals = new Map<string, { sum: number; count: number }>();
  for (const row of rows) {
    for (const [key, score] of Object.entries(scores(row))) {
      const total = totals.get(key) ?? { sum: 0, count: 0 };
      total.sum += score;
      total.count++;
      totals.set(key, total);
    }
  }
  return Object.fromEntries(
    [...totals].map(([key, { sum, count }]) => [key === 'rr_at_5' ? 'mrr_at_5' : key, sum / count]),
  );
}

function firstRank(hits: RagChunk[], example: Example, requireSource = true) {
  const index = hits.findIndex(
    (hit) =>
      (!requireSource || hit.metadata.source === example.source) && hit.pageContent.includes(example.phrase),
  );
  return index < 0 ? null : index + 1;
}

function measure(example: Example, strategy: Strategy, hits: RagChunk[], start: number, end: number): Trial {
  return {
    id: example.id,
    strategy,
    start,
    end,
    hits,
    rank: firstRank(hits, example),
    phraseRank: firstRank(hits, example, false),
  };
}

function checkLabels(chunks: RagChunk[]) {
  for (const example of ragDataset) {
    if (!chunks.some((c) => c.metadata.source === example.source && c.pageContent.includes(example.phrase))) {
      throw new Error('评测依据已失效，请核对题目和切片：' + example.id);
    }
  }
}

// 基线就是同一请求的第一次真实召回。自检和题集评分不能参与选择最佳轮次。
export async function compareCorrective(
  db: DatabaseSync,
  chunks: RagChunk[],
  model: VectorModel,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  checkLabels(chunks);
  const search = queryRetrieval(db, chunks, model, signal);
  const trials: Measurement[] = [];
  const diagnostics = [];
  for (const example of ragDataset) {
    const start = Date.now();
    const result = await runCorrective(
      example.question,
      {
        retrieve: async (query) => (await search(query, 'original')).hits,
      },
      signal,
      {},
      true,
    );
    const end = Date.now();
    const first = result.rounds[0];
    diagnostics.push({
      id: example.id,
      status: result.status,
      queries: result.rounds.length,
      coverage: result.rounds.map((r) => r.grade.first.toFixed(2)).join(' → '),
      ranks: result.rounds.map((r) => firstRank(r.hits, example) ?? '未召回').join(' → '),
      selected: result.rounds.indexOf(result.best) + 1,
    });
    for (const strategy of correctiveStrategies) {
      const baseline = strategy === 'baseline';
      const { hits } = baseline ? first : result.best;
      const rank = firstRank(hits, example);
      trials.push({
        id: example.id,
        strategy,
        start,
        end: baseline ? first.end : end,
        queries: baseline ? 1 : result.rounds.length,
        pool: { size: hits.length, rank },
        rank: rank !== null && rank <= 5 ? rank : null,
        phraseRank: firstRank(hits.slice(0, 5), example, false),
      });
    }
  }
  checkMatrix(trials, 'corrective');
  return { trials, diagnostics };
}

// 每种策略独立跑查询图，计时含编码及融合，不调用重排、生成和 Judge。
export async function compareQueries(
  db: DatabaseSync,
  chunks: RagChunk[],
  model: VectorModel,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  checkLabels(chunks);
  const retrieve = queryRetrieval(db, chunks, model, signal);
  const trials: Measurement[] = [];
  for (const example of ragDataset) {
    for (const strategy of queryStrategies) {
      const start = Date.now();
      const { hits, queries } = await retrieve(example.question, strategy);
      const end = Date.now();
      const rank = firstRank(hits, example);
      trials.push({
        id: example.id,
        strategy,
        start,
        end,
        queries,
        pool: { size: hits.length, rank },
        rank: rank !== null && rank <= 5 ? rank : null,
        phraseRank: firstRank(hits.slice(0, 5), example, false),
      });
    }
  }
  checkMatrix(trials, 'queries');
  return trials;
}

// 先完成全部检索。相同问题只编码一次，单行耗时仅覆盖检索器，不含共享编码或后续生成。
export async function compareRetrieval(
  db: DatabaseSync,
  chunks: RagChunk[],
  model: VectorModel,
  signal: AbortSignal,
  scorer?: PairScorer,
) {
  signal.throwIfAborted();
  checkLabels(chunks);
  const trials: Trial[] = [];
  for (const example of ragDataset) {
    const { question } = example;
    signal.throwIfAborted();
    const vector = await model.embedQuery(question);
    const embeddings = async () => ({
      fingerprint: model.fingerprint,
      embedDocuments: model.embedDocuments.bind(model),
      embedQuery: async () => vector,
    });
    if (scorer) {
      // 共享一次召回。两行计时从同一时刻开始，差值包含本机重排进程启动与推理。
      const retriever = new ProjectRetriever(db, chunks, { candidates: true, embeddings, signal });
      const start = Date.now();
      const candidates = await retriever.invoke(question, { signal });
      const recalled = Date.now();
      const top = await rerank(question, candidates, signal, scorer);
      const end = Date.now();
      const pool = { size: candidates.length, rank: firstRank(candidates, example) };
      trials.push(
        { ...measure(example, 'rrf30', candidates.slice(0, 5), start, recalled), pool },
        {
          ...measure(
            example,
            'reranked',
            top.map(({ doc }) => doc),
            start,
            end,
          ),
          pool,
        },
      );
      continue;
    }
    for (const strategy of strategies) {
      signal.throwIfAborted();
      const retriever = new ProjectRetriever(db, chunks, {
        mode: strategy,
        signal,
        embeddings,
        onFallback: () => {
          throw new Error('混合检索发生降级，已停止本轮对照。');
        },
      });
      const start = Date.now();
      const hits = await retriever.invoke(question, { signal });
      const end = Date.now();
      trials.push(measure(example, strategy, hits, start, end));
    }
  }
  signal.throwIfAborted();
  return trials;
}

// 问题和候选证据固定后才提供生成能力。只评审通过第九课引用检查的回答。
export async function assessTrials(
  trials: Trial[],
  budget: number,
  signal: AbortSignal,
  ports = { generate: generateAnswer, judge: judgeAnswer },
) {
  if (budget !== callBudget) throw new Error('评审需要完整对照和明确的调用预算。');
  checkMatrix(trials);
  let answers = 0,
    judges = 0;
  const results: Measurement[] = [];
  for (const { hits, ...trial } of trials) {
    signal.throwIfAborted();
    const example = ragDataset.find((item) => item.id === trial.id);
    if (!example) throw new Error('未知教学题。');
    const result = await runRagGraph(
      example.question,
      {
        retrieve: async () => hits,
        generate: (input, signal) => {
          answers++;
          return ports.generate(input, signal);
        },
      },
      signal,
    );
    const { status } = result;
    if (status === 'preview') throw new Error('未执行生成分支。');
    if (status !== 'answered') {
      results.push({ ...trial, assessment: { status } });
      continue;
    }
    signal.throwIfAborted();
    judges++;
    const verdict = await ports.judge(
      {
        question: example.question,
        reference: example.reference,
        answer: result.answer,
        sources: result.sources.map(({ number, text }) => ({ number, text })),
      },
      signal,
    );
    signal.throwIfAborted();
    results.push({ ...trial, assessment: { status, answer: result.answer, verdict } });
  }
  return { results, answers, judges };
}
