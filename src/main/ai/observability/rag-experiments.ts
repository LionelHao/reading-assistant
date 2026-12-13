import './bootstrap.ts';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ragDataset } from '../rag/dataset.ts';
import {
  checkMatrix,
  scores,
  experimentStrategies,
  summarize,
  type ExperimentMode,
  type Measurement,
} from '../rag/compare.ts';
import { traceSettings } from './transport.ts';
import { redactPayload } from './redaction.ts';

// LangSmith 外部实验接口按 dataset_name 和 row_id 对齐多轮结果。改题或改标注另开数据集。
const version = createHash('sha256').update(JSON.stringify(ragDataset)).digest('hex').slice(0, 12);
export const datasetName = 'reading-rag-12-' + version;
const endpoint = 'https://api.smith.langchain.com/api/v1/datasets/upload-experiment';
const receipt = z.object({
  dataset: z.object({ id: z.uuid(), name: z.literal(datasetName) }),
  experiment: z.object({ id: z.uuid(), name: z.string(), reference_dataset_id: z.uuid() }),
});

// UUID v5 的 URL 命名空间。相同题目在不同策略中必须使用同一行 ID。
function rowId(id: string) {
  const bytes = createHash('sha1')
    .update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex'))
    .update('urn:' + datasetName + ':' + id)
    .digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join(
    '-',
  );
}

function feedback(values: Record<string, number>) {
  return Object.entries(values).map(([key, score]) => ({
    key,
    // LangSmith Feedback 的小数位上限为四位。汇总在舍入前计算。
    score: Number(z.number().min(0).max(1).parse(score).toFixed(4)),
  }));
}

function batches(rows: Measurement[], mode: ExperimentMode) {
  checkMatrix(rows, mode);
  const batch = randomUUID().slice(0, 8);
  const expected = experimentStrategies(mode);
  return expected.map((strategy) => {
    const group = rows.filter((row) => row.strategy === strategy);
    const label = {
      keyword: 'bm25',
      vector: 'bge-m3',
      hybrid: 'hybrid-rrf',
      rrf30: 'rrf30',
      reranked: 'rrf30-bge-reranker-v2-m3',
      original: 'q14-original',
      rewrite: 'q14-mock-rewrite',
      multi: 'q14-mock-multi',
      hyde: 'q14-mock-hyde',
      auto: 'q14-mock-auto',
      baseline: 'q15-original',
      corrected: 'q15-corrective-mock-rewrite',
    }[strategy];
    const results = group.map((row) => {
      const example = ragDataset.find((item) => item.id === row.id);
      if (!example || row.end < row.start) throw new Error('实验行无效。');
      return {
        row_id: rowId(example.id),
        inputs: { question: example.question },
        expected_outputs: { answer: example.reference },
        // 不展开原始行。命中文档、候选回答和评审理由始终留在发布载荷之外。
        actual_outputs: {
          rank: row.rank,
          phrase_rank: row.phraseRank,
          ...(mode && row.pool ? { candidate_count: row.pool.size, candidate_rank: row.pool.rank } : {}),
          ...(mode === 'queries' || mode === 'corrective' ? { query_count: row.queries } : {}),
        },
        evaluation_scores: feedback(scores(row)),
        start_time: new Date(row.start).toISOString(),
        end_time: new Date(row.end).toISOString(),
        run_name: label,
      };
    });
    return {
      dataset_name: datasetName,
      experiment_name: [label, rows[0].assessment ? 'judged' : 'retrieval', batch].join('-'),
      experiment_start_time: new Date(Math.min(...group.map((row) => row.start))).toISOString(),
      experiment_end_time: new Date(Math.max(...group.map((row) => row.end))).toISOString(),
      summary_experiment_scores: feedback(summarize(group)),
      results,
    };
  });
}

// 只在显式 --publish 分支获取发布能力。常规 Trace 仍关闭，避免额外上传题目之外的内容。
export function experimentPublisher(mode: string | undefined, experimentMode: ExperimentMode = false) {
  const settings = traceSettings({ ...process.env, READING_LANGSMITH_MODE: mode });
  if (settings?.mode !== 'full') throw new Error('发布实验需要显式 full 模式、LangSmith 密钥及有效配置。');
  const secrets = [
    settings.key,
    process.env.DEEPSEEK_API_KEY,
    process.env.DEEPSEEK_SEARCH_API_KEY,
    process.env.LANGCHAIN_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.GH_TOKEN,
    process.env.GITHUB_TOKEN,
  ].filter((s): s is string => Boolean(s));
  return async (
    rows: Measurement[],
    signal: AbortSignal,
    onPublished: (name: string, id: string, datasetId: string) => void,
  ) => {
    signal.throwIfAborted();
    const requests = batches(rows, experimentMode).map((body) => {
      // 外部实验协议用 key 表示固定评分名。逐个检查文本值，保留协议字段名。
      const values: string[] = [];
      const payload = JSON.stringify(body, (_field, value: unknown) => {
        if (typeof value === 'string') values.push(value);
        return value;
      });
      if (JSON.stringify(redactPayload({ values }, secrets)) !== JSON.stringify({ values }))
        throw new Error('实验数据未通过凭据检查。');
      return { name: body.experiment_name, payload };
    });
    let datasetId: string | undefined;
    for (const { name, payload } of requests) {
      signal.throwIfAborted();
      let status: number | undefined;
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json', 'x-api-key': settings.key },
          body: payload,
          signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        });
        status = response.status;
        if (!response.ok) throw new Error('发布被拒绝。');
        const { dataset, experiment } = receipt.parse(await response.json());
        if (
          experiment.name !== name ||
          experiment.reference_dataset_id !== dataset.id ||
          (datasetId && datasetId !== dataset.id)
        )
          throw new Error('实验未对齐。');
        datasetId = dataset.id;
        onPublished(name, experiment.id, dataset.id);
      } catch {
        signal.throwIfAborted();
        throw new Error(
          '未能确认实验 ' +
            name +
            ' 的写入' +
            (status ? '（HTTP ' + status + '）' : '') +
            '，已停止。请先在 LangSmith 核对已提交的记录。',
        );
      }
    }
  };
}
