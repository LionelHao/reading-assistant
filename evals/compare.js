import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { projectDocuments, projectRoot } from '../src/main/ai/rag/documents.ts';
import { ragDataset } from '../src/main/ai/rag/dataset.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { localEmbeddings } from '../src/main/ai/rag/embeddings.ts';
import { openProjectIndex } from '../src/main/ai/rag/store.ts';
import {
  compareRetrieval,
  assessTrials,
  strategies,
  summarize,
  callBudget,
} from '../src/main/ai/rag/compare.ts';
import { datasetName, experimentPublisher } from '../src/main/ai/observability/rag-experiments.ts';

export async function compare(args, configuredMode) {
  const { values } = parseArgs({
    args,
    options: { publish: { type: 'boolean' }, judge: { type: 'boolean' }, 'max-calls': { type: 'string' } },
  });
  if (values.judge ? values['max-calls'] !== String(callBudget) : values['max-calls'] !== undefined)
    throw new Error('真实回答和评审必须同时指定 --judge --max-calls ' + callBudget + '，默认仅测检索。');
  process.env.READING_LANGSMITH_MODE = 'off';
  if (values.publish || values.judge) {
    const path = join(projectRoot, '.env');
    if (existsSync(path)) process.loadEnvFile(path);
  }
  // 只使用本次 shell 显式传入的模式授权发布，关闭常规追踪。
  const publish = values.publish ? experimentPublisher(configuredMode) : undefined;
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
      trials = await compareRetrieval(db, chunks, model, signal);
    } finally {
      db.close();
    }
    console.table(
      ragDataset.map(({ id, question }) => ({
        question,
        ...Object.fromEntries(
          trials.filter((row) => row.id === id).map((row) => [row.strategy, row.rank ?? '未命中']),
        ),
      })),
    );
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
      strategies.map((strategy) => {
        const rows = results.filter((r) => r.strategy === strategy);
        return { strategy, ...summarize(rows), judged: rows.filter((r) => r.assessment?.verdict).length };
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
