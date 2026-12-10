import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { projectDocuments, projectRoot } from '../src/main/ai/rag/documents.ts';
import { ragDataset } from '../src/main/ai/rag/dataset.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { localReranker } from '../src/main/ai/rag/rerank.ts';
import { localEmbeddings } from '../src/main/ai/rag/embeddings.ts';
import { openProjectIndex } from '../src/main/ai/rag/store.ts';
import {
  compareRetrieval,
  compareQueries,
  compareCorrective,
  experimentStrategies,
  assessTrials,
  summarize,
  callBudget,
} from '../src/main/ai/rag/compare.ts';
import { datasetName, experimentPublisher } from '../src/main/ai/observability/rag-experiments.ts';

export async function compare(args, configuredMode) {
  const { values } = parseArgs({
    args,
    options: {
      rerank: { type: 'boolean' },
      queries: { type: 'boolean' },
      corrective: { type: 'boolean' },
      publish: { type: 'boolean' },
      judge: { type: 'boolean' },
      'max-calls': { type: 'string' },
    },
  });
  if (
    values.corrective &&
    (values.queries || values.rerank || values.judge || values['max-calls'] !== undefined)
  )
    throw new Error('--corrective 对照只允许原问与纠错检索。');
  const mode = values.corrective ? 'corrective' : values.queries ? 'queries' : Boolean(values.rerank);
  if (values.queries && (values.rerank || values.judge || values['max-calls'] !== undefined))
    throw new Error('--queries 对照仅测检索，不能启用重排、生成或评审。');
  if (values.rerank && (values.judge || values['max-calls'] !== undefined))
    throw new Error('--rerank 对照只允许检索，不执行生成和评审。');
  if (values.judge ? values['max-calls'] !== String(callBudget) : values['max-calls'] !== undefined)
    throw new Error('真实回答和评审必须同时指定 --judge --max-calls ' + callBudget + '，默认仅测检索。');
  process.env.READING_LANGSMITH_MODE = 'off';
  if (values.publish || values.judge) {
    const path = join(projectRoot, '.env');
    if (existsSync(path)) process.loadEnvFile(path);
  }
  // 只使用本次 shell 显式传入的模式授权发布，关闭常规追踪。
  const publish = values.publish ? experimentPublisher(configuredMode, mode) : undefined;
  if (values.judge && !process.env.DEEPSEEK_API_KEY?.trim()) throw new Error('评审需要配置生成模型密钥。');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  const { signal } = controller;
  try {
    const chunks = splitDocuments(projectDocuments());
    const db = openProjectIndex(true);
    let trials;
    try {
      const model = await localEmbeddings(signal);
      console.log('Dataset', datasetName, '片段数', chunks.length, '查询模型', model.fingerprint);
      db.exec('BEGIN');
      const score = (question, passages, signal) => {
        console.log('本机重排', question, passages.length, '个候选');
        return localReranker(question, passages, signal);
      };
      if (values.corrective) {
        const paired = await compareCorrective(db, chunks, model, signal);
        trials = paired.trials;
        console.log('本机证据检查，selected 为选中的轮次。仅按真实检索名次评分。');
        console.table(paired.diagnostics);
      } else
        trials = values.queries
          ? await compareQueries(db, chunks, model, signal)
          : await compareRetrieval(db, chunks, model, signal, values.rerank ? score : undefined);
    } finally {
      db.close();
    }
    console.table(
      ragDataset.map(({ id, question }) => ({
        question,
        ...(values.rerank ? poolStats(trials.filter((row) => row.id === id)) : {}),
        ...Object.fromEntries(
          trials.filter((row) => row.id === id).map((row) => [row.strategy, row.rank ?? '未命中']),
        ),
      })),
    );
    if (values.queries || values.corrective) {
      console.log('前 30 名中的指定证据排名（模拟扩展，本机真实检索）');
      console.table(
        ragDataset.map(({ id }) => ({
          id,
          ...Object.fromEntries(
            trials.filter((row) => row.id === id).map((row) => [row.strategy, row.pool.rank ?? '未召回']),
          ),
        })),
      );
    }
    for (const row of trials) {
      if (row.rank !== row.phraseRank)
        console.log(
          row.id,
          row.strategy,
          '指定来源名次',
          row.rank ?? '未命中',
          '任意来源短语名次',
          row.phraseRank,
        );
    }
    let results = trials;
    if (values.judge) {
      const assessed = await assessTrials(trials, callBudget, signal);
      results = assessed.results;
      console.log('回答调用', assessed.answers, '评审调用', assessed.judges);
      console.table(
        results.map(({ id, strategy, assessment }) => ({
          id,
          strategy,
          status: assessment.status,
          answer: assessment.answer,
          ...assessment.verdict,
        })),
      );
    }
    console.table(
      experimentStrategies(mode).map((strategy) => {
        const rows = results.filter((r) => r.strategy === strategy);
        return {
          strategy,
          ...summarize(rows),
          ...(values.queries || values.corrective
            ? { queries: rows.reduce((total, row) => total + row.queries, 0) }
            : {}),
          judged: rows.filter((r) => r.assessment?.verdict).length,
        };
      }),
    );
    if (publish)
      await publish(results, signal, (name, id, datasetId) =>
        console.log('已写入', name, id, 'Dataset ID', datasetId),
      );
  } finally {
    process.removeListener('SIGINT', cancel);
  }
}

function poolStats([before, after]) {
  return {
    candidates: before.pool.size,
    candidateRank: before.pool.rank ?? '未召回',
    rerankMs: after.end - before.end,
  };
}
