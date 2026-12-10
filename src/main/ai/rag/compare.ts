import '../observability/bootstrap.ts';
import type { DatabaseSync } from 'node:sqlite';
import { generateAnswer } from './answer.ts';
import { ragDataset, type Example } from './dataset.ts';
import { runRagGraph } from './graph.ts';
import { judgeAnswer, type Verdict } from './judge.ts';
import { ProjectRetriever } from './retriever.ts';
import type { RagChunk } from './split.ts';
import type { VectorModel } from './store.ts';

export const strategies = ['keyword', 'vector', 'hybrid'] as const;
export type Strategy = (typeof strategies)[number];
export const callBudget = ragDataset.length * strategies.length * 2;

export interface Measurement {
  id: Example['id'];
  strategy: Strategy;
  rank: number | null;
  phraseRank: number | null;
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

export function scores({ rank, phraseRank, assessment }: Measurement) {
  const result: Record<string, number> = retrievalScores(rank);
  result.phrase_at_5 = retrievalScores(phraseRank).hit_at_5;
  if (assessment) result.answered = Number(assessment.status === 'answered');
  if (assessment?.status === 'answered') {
    const { correctness, groundedness, citationSupport } = assessment.verdict;
    result.correctness = Number(correctness);
    result.groundedness = Number(groundedness);
    result.citation_support = Number(citationSupport);
  }
  return result;
}

export function checkMatrix(rows: Measurement[]) {
  if (
    rows.length !== ragDataset.length * strategies.length ||
    rows.some((row) => Boolean(row.assessment) !== Boolean(rows[0].assessment)) ||
    strategies.some((strategy) =>
      ragDataset.some(
        (example) => rows.filter((row) => row.strategy === strategy && row.id === example.id).length !== 1,
      ),
    )
  ) {
    throw new Error('评测不完整或重复，请核对题目、策略与评分状态。');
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

// 先完成全部检索。相同问题只编码一次，单行耗时仅覆盖检索器，不含共享编码或后续生成。
export async function compareRetrieval(
  db: DatabaseSync,
  chunks: RagChunk[],
  model: VectorModel,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  for (const example of ragDataset) {
    if (!chunks.some((c) => c.metadata.source === example.source && c.pageContent.includes(example.phrase))) {
      throw new Error('评测依据已失效，请核对题目和切片：' + example.id);
    }
  }
  const trials: Trial[] = [];
  for (const { question, id, source, phrase } of ragDataset) {
    signal.throwIfAborted();
    const vector = await model.embedQuery(question);
    const embeddings = async () => ({
      fingerprint: model.fingerprint,
      embedDocuments: model.embedDocuments.bind(model),
      embedQuery: async () => vector,
    });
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
      const index = hits.findIndex(
        (hit) => hit.metadata.source === source && hit.pageContent.includes(phrase),
      );
      const phraseIndex = hits.findIndex((hit) => hit.pageContent.includes(phrase));
      trials.push({
        id,
        strategy,
        start,
        end,
        rank: index < 0 ? null : index + 1,
        phraseRank: phraseIndex < 0 ? null : phraseIndex + 1,
        hits,
      });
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
