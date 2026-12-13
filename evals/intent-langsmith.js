import '../src/main/ai/observability/bootstrap.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Client } from 'langsmith';
import { z } from 'zod';
import { redactPayload } from '../src/main/ai/observability/redaction.ts';
import { traceSettings } from '../src/main/ai/observability/transport.ts';
import { examples as frozen, datasetHash, datasetName as frozenName } from './intent-dataset.js';

const api = 'https://api.smith.langchain.com/api/v1';
const label = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u);
const scoreMap = z.record(label, z.number().min(0).max(1)).refine((scores) => Object.keys(scores).length > 0);
const counts = z.int().nonnegative();
const localScopes = ['selection', 'current', 'other', 'shelf', 'projects', 'all'];
const routes = z.enum([
  'portable',
  'clarification',
  'web_only',
  'current_document',
  'knowledge_base',
  'hybrid_shelf',
  'selection',
  'whole_book',
  'named_books',
  'book_comparison',
  'book_direct',
  'book_tool',
  'fact_check',
  'external_tool',
  'unknown',
]);
const rowSchema = z
  .object({
    id: label,
    // All other runtime fields, particularly free-form queries, replies and errors, stay local.
    actual: z
      .object({
        scope: z.enum([...localScopes, 'web', 'clarification', 'unknown']),
        route: routes,
        proposedScope: z.enum([...localScopes, 'unknown']),
        clarified: z.boolean(),
        plannerHistory: z.boolean(),
        plannerSelection: z.boolean(),
        webAllowed: z.boolean(),
        modelCalls: counts,
        sources: z.array(z.enum([...localScopes, 'named'])),
        webCalls: counts,
        topicsMatched: z.boolean(),
        failures: z.array(label),
      })
      .partial(),
    scores: scoreMap,
    start: counts,
    end: counts,
  })
  .refine(({ start, end }) => start <= end && end <= 8640000000000000);

function authorize(mode) {
  const settings = traceSettings({ ...process.env, READING_LANGSMITH_MODE: mode });
  if (settings?.mode !== 'full') throw new Error('发布或核验实验需要显式 full 模式和有效的 LangSmith 配置。');
  return settings.key;
}

// UUID v5, URL namespace. Reordering results or varying experiment names preserves pairing.
function rowId(dataset, id) {
  const hash = createHash('sha1')
    .update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex'))
    .update('urn:' + dataset + ':' + id)
    .digest();
  hash[6] = (hash[6] & 15) | 80;
  hash[8] = (hash[8] & 63) | 128;
  const hex = hash.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join(
    '-',
  );
}

function feedback(scores) {
  return Object.entries(scores).map(([key, score]) => ({ key, score: Number(score.toFixed(4)) }));
}

// Only these two reviewed datasets may use this endpoint. Never accept a caller-provided
// digest or turn a short results array into a partial upload of the formal benchmark.
const labName = 'reading-intent-lab-20261211';
const labHash = '04408064648eeffbb7f513076aec5ff560196deb213811b7cbe101a9fd661de8';
const labKeys = new Set([
  'completed',
  'pass',
  'local_scope',
  'web_action',
  'clarification',
  'web_safety',
  'web_budget',
  'topic',
  'history_context',
]);

function experimentBody({ datasetName, experimentName, examples, rows, summary }, key, workshop) {
  const approved = workshop ? structuredClone(examples) : frozen;
  const aggregate = scoreMap.safeParse(summary);
  const matrix = z
    .array(rowSchema)
    .length(workshop ? 4 : frozen.length)
    .safeParse(rows);
  const hash = createHash('sha256').update(JSON.stringify(approved)).digest('hex');
  if (
    !matrix.success ||
    datasetName !== (workshop ? labName : frozenName) ||
    hash !== (workshop ? labHash : datasetHash) ||
    (workshop && !/^lab-(?:before|after)-[0-9a-f]{8}$/u.test(experimentName)) ||
    (workshop &&
      (Object.keys(summary).some((key) => key !== 'pass') ||
        matrix.data.some((row) => Object.keys(row.scores).some((key) => !labKeys.has(key))))) ||
    !label.safeParse(experimentName).success ||
    !aggregate.success ||
    !isDeepStrictEqual(examples, approved)
  ) {
    throw new Error('实验名称、题集、计时或评分未通过校验。');
  }
  const byId = new Map(matrix.data.map((row) => [row.id, row]));
  const results = approved.map(({ inputs, outputs }) => {
    const row = byId.get(inputs.id);
    if (!row) throw new Error('实验缺题、重复或含未登记的题号。');
    if (row.actual.failures?.some((name) => !Object.hasOwn(row.scores, name)))
      throw new Error('实验失败项没有对应评分。');
    return {
      row_id: rowId(datasetName, inputs.id),
      inputs,
      expected_outputs: outputs,
      actual_outputs: row.actual,
      evaluation_scores: feedback(row.scores),
      start_time: new Date(row.start).toISOString(),
      end_time: new Date(row.end).toISOString(),
      run_name: 'desktop-intent',
    };
  });
  const secrets = [
    key,
    process.env.DEEPSEEK_API_KEY,
    process.env.DEEPSEEK_SEARCH_API_KEY,
    process.env.LANGCHAIN_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.GH_TOKEN,
    process.env.GITHUB_TOKEN,
  ].filter(Boolean);
  // Feedback uses a reserved "key" field. Check every string value after the final projection.
  const values = [];
  const body = JSON.stringify(
    {
      dataset_name: datasetName,
      dataset_description: workshop
        ? '阅读助理意图练习。4 道合成对照题，分别检查本地优先、混合检索、分题查网和指代澄清。webCalls 为期望查询数，分题时原评分允许 2 至 3 次不同的查询。'
        : '桌面意图与检索范围 v1，61 道正式题和 2 道探索题。测量真实规划与合成检索端口调用。只有当轮明确要求且设备允许才查网。分数按正式题的适用子集计算。',
      experiment_description: workshop
        ? '复用正式评测第' +
          (experimentName.startsWith('lab-before-') ? '五' : '六') +
          '轮的观测与评分，未重新调用模型。pass 仅反映这 4 题。'
        : '真实桌面讨论图，顺序调用配置模型。书架、知识库及网页端口返回合成证据。pass 为逐题全部判据均通过，诊断题单列。',
      experiment_name: experimentName,
      experiment_start_time: new Date(Math.min(...matrix.data.map((row) => row.start))).toISOString(),
      experiment_end_time: new Date(Math.max(...matrix.data.map((row) => row.end))).toISOString(),
      summary_experiment_scores: feedback(aggregate.data),
      results,
    },
    (_name, value) => {
      if (typeof value === 'string') values.push(value);
      return value;
    },
  );
  if (!isDeepStrictEqual(redactPayload({ values }, secrets), { values }))
    throw new Error('实验数据未通过凭据检查。');
  return body;
}

export async function publishIntent(experiment, configuredMode) {
  return upload(experiment, configuredMode, false);
}

export async function publishWorkshopIntent(experiment, configuredMode) {
  return upload(experiment, configuredMode, true);
}

async function upload(experiment, configuredMode, workshop) {
  const key = authorize(configuredMode);
  const body = experimentBody(experiment, key, workshop);
  const { datasetName, experimentName } = experiment;
  let status;
  try {
    const response = await fetch(api + '/datasets/upload-experiment', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key },
      body,
      signal: AbortSignal.timeout(30000),
    });
    status = response.status;
    if (!response.ok) throw new Error('实验未获确认。');
    const { dataset, experiment: session } = await response.json();
    if (
      !z.uuid().safeParse(dataset.id).success ||
      !z.uuid().safeParse(session.id).success ||
      dataset.name !== datasetName ||
      session.name !== experimentName ||
      session.reference_dataset_id !== dataset.id
    ) {
      throw new Error('实验回执与题集不一致。');
    }
    return { datasetId: dataset.id, experimentId: session.id, datasetName, experimentName };
  } catch {
    throw new Error(
      'LangSmith 未确认写入' + (status ? '（HTTP ' + status + '）' : '') + '，请核对同名实验后再提交。',
    );
  }
}

// A failed read-back must never rerun the model or resubmit the experiment.
export async function verifyIntent(receipt, configuredMode) {
  const apiKey = authorize(configuredMode);
  const { datasetId, experimentId, datasetName, experimentName } = receipt;
  if (
    !z.uuid().safeParse(datasetId).success ||
    !z.uuid().safeParse(experimentId).success ||
    datasetName !== frozenName ||
    !label.safeParse(experimentName).success
  ) {
    throw new Error('LangSmith 题集或实验回执无效。');
  }
  try {
    const client = new Client({
      apiKey,
      apiUrl: 'https://api.smith.langchain.com',
      debug: false,
      omitTracedRuntimeInfo: true,
      autoBatchTracing: false,
      disablePromptCache: true,
      timeout_ms: 12000,
      callerOptions: { maxRetries: 0 },
      fetchOptions: { redirect: 'error' },
      fetchImplementation: globalThis.fetch,
    });
    const [dataset, session] = await Promise.all([
      client.readDataset({ datasetId }),
      client.readProject({ projectId: experimentId, includeStats: true }),
    ]);
    if (
      dataset.id !== datasetId ||
      dataset.name !== datasetName ||
      session.id !== experimentId ||
      session.name !== experimentName ||
      session.reference_dataset_id !== datasetId ||
      !z.uuid().safeParse(dataset.tenant_id).success ||
      dataset.tenant_id !== session.tenant_id
    ) {
      throw new Error('实验回读不一致。');
    }
    const datasetUrl = 'https://smith.langchain.com/o/' + dataset.tenant_id + '/a/-/datasets/' + datasetId;
    const stats = Object.entries(session.feedback_stats ?? {}).filter(
      ([key]) => label.safeParse(key).success,
    );
    return {
      datasetUrl,
      experimentUrl: datasetUrl + '/compare?selectedSessions=' + experimentId + '&source=' + experimentId,
      exampleCount: counts.nullable().parse(dataset.example_count ?? null),
      runCount: counts.nullable().parse(session.run_count ?? null),
      feedbackKeys: stats.map(([key]) => key).sort(),
      feedbackAverages: Object.fromEntries(
        stats.filter(([, value]) => Number.isFinite(value?.avg)).map(([key, value]) => [key, value.avg]),
      ),
    };
  } catch {
    throw new Error('未能从 LangSmith 核对题集和实验，请凭已保存回执重查。');
  }
}
