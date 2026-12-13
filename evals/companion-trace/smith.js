import '../../src/main/ai/observability/bootstrap.ts';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs, parseEnv } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { traceSettings } from '../../src/main/ai/observability/transport.ts';
import { fingerprint } from '../companions/dataset.js';
import { verifyExperiment, verifyChildren } from '../companion-smith/verify.js';
import { projectNative, bindNative } from './smith-project.js';

const api = 'https://api.smith.langchain.com';
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const save = (file, v) => writeFileSync(file, JSON.stringify(v, null, 2), { flag: 'wx', mode: 0o600 });
const receiptSchema = z.object({
  datasetId: z.uuid(),
  experimentId: z.uuid(),
  datasetName: z.string(),
  experimentName: z.string(),
});

// A lost reply cannot safely be treated as a rejected write. Keep a marker
// for later investigation and never resend an ambiguous batch.
async function once(dir, label, body, write) {
  const path = join(dir, label + '.json');
  const hash = fingerprint(body);
  if (existsSync(path)) {
    const prior = read(path);
    if (prior.hash !== hash) throw Error('回执摘要不一致');
    return prior.receipt;
  }
  if (!write) throw Error('缺少已确认回执');
  save(path + '.pending', { hash });
  const receipt = await write();
  save(path, { hash, receipt });
  return receipt;
}

async function submit(send, key, body, experiment) {
  const url = api + (experiment ? '/api/v1/datasets/upload-experiment' : '/runs/batch');
  let status;
  try {
    const response = await send(url, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify(body),
    });
    status = response.status;
    if (!response.ok || response.redirected || (response.url && response.url !== url)) {
      await response.body?.cancel();
      throw Error('HTTP ' + response.status);
    }
    if (!experiment) {
      await response.body?.cancel();
      return { count: body.post.length };
    }
    const { dataset, experiment: session } = await response.json();
    if (
      dataset.name !== body.dataset_name ||
      session.name !== body.experiment_name ||
      session.reference_dataset_id !== dataset.id
    )
      throw Error('回执不匹配');
    return receiptSchema.parse({
      datasetId: dataset.id,
      datasetName: dataset.name,
      experimentId: session.id,
      experimentName: session.name,
    });
  } catch {
    if (Number.isInteger(status) && status >= 300 && status <= 599) throw Error('提交未确认 HTTP ' + status);
    throw Error('提交未确认');
  }
}

const timestamp = z.iso.datetime({ offset: true });
function sameInstant(actual, expected) {
  if (typeof actual !== 'string') return false;
  // Run queries can return UTC without the suffix. Never let the local time
  // zone change the instant, or Date.parse discard a sub-millisecond change.
  const iso = /(?:Z|[+-]\d\d:\d\d)$/u.test(actual) ? actual : actual + 'Z';
  if (!timestamp.safeParse(iso).success) return false;
  const fraction = (value) => (/\.(\d+)/u.exec(value)?.[1] ?? '').replace(/0+$/u, '');
  return Date.parse(iso) === Date.parse(expected) && fraction(iso) === fraction(expected);
}

// 034 verifies hierarchy, experiment membership and scores. Native runs
// additionally compare the recorded contents and genuine execution windows.
function withEvidence(send, nodes) {
  return async (url, init) => {
    if (url !== api + '/api/v1/runs/query') return send(url, init);
    const query = JSON.parse(init.body);
    if (query.is_root) return send(url, init);
    query.select.push('inputs', 'outputs', 'name', 'run_type', 'start_time', 'end_time');
    const response = await send(url, { ...init, body: JSON.stringify(query) });
    if (response.ok) {
      const { runs } = await response.clone().json();
      for (const actual of runs) {
        const node = nodes.get(actual.id);
        if (
          !node ||
          actual.name !== node.name ||
          actual.run_type !== node.run_type ||
          !sameInstant(actual.start_time, node.start_time) ||
          !sameInstant(actual.end_time, node.end_time) ||
          // The service returns null for an empty input map on marker spans.
          !isDeepStrictEqual(node.inputs, actual.inputs === null ? {} : actual.inputs) ||
          !isDeepStrictEqual(node.outputs, actual.outputs)
        )
          throw Error('原生节点内容不一致');
      }
    }
    return response;
  };
}

export async function publishNative({
  raw,
  preview,
  approved,
  operation,
  mode,
  key,
  secrets = [],
  send,
  workspace = '.companion-reports',
}) {
  if (
    mode !== 'full' ||
    !key ||
    raw.mode !== 'live' ||
    !['results', 'traces', 'verify'].includes(operation) ||
    typeof send !== 'function'
  )
    throw Error('缺少本轮授权或配置');
  const { payload, digest } = projectNative(raw, [key, ...secrets]);
  if (digest !== approved || !isDeepStrictEqual({ payload, digest }, preview)) throw Error('预览不匹配');
  const dir = join(workspace, 'smith-native-' + digest);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { body } = payload;
  const receipt = receiptSchema.parse(
    await once(dir, 'experiment', body, operation === 'results' ? () => submit(send, key, body, true) : null),
  );
  if (receipt.datasetName !== body.dataset_name || receipt.experimentName !== body.experiment_name)
    throw Error('回执不匹配');
  if (operation === 'results') return receipt;
  const { roots, datasetUrl, experimentUrl, feedbackKeys } = await verifyExperiment(receipt, body, key, send);
  const nodes = bindNative(payload, roots);
  if (operation === 'traces') {
    for (let offset = 0; offset < nodes.length; offset += 50) {
      const batch = { post: nodes.slice(offset, offset + 50), patch: [] };
      await once(dir, 'nodes-' + offset, batch, () => submit(send, key, batch, false));
    }
    return { roots: roots.length, submitted: nodes.length };
  }
  const expected = new Map(nodes.map((n) => [n.id, n]));
  const ids = await verifyChildren(
    receipt,
    nodes.map((n) => n.id),
    key,
    withEvidence(send, expected),
    expected,
  );
  if (ids.length !== nodes.length) throw Error('子节点尚未全部核实');
  const workspaceUrl = datasetUrl.split('/a/-/datasets/')[0];
  const result = {
    digest,
    ...receipt,
    datasetUrl,
    experimentUrl,
    feedbackKeys,
    children: ids.length,
    traces: roots.map((r) => ({
      caseId: r.caseId,
      traceId: r.id,
      url: workspaceUrl + '/projects/p/' + receipt.experimentId + '/r/' + r.id,
    })),
  };
  const verified = join(dir, 'verified.json');
  if (!existsSync(verified)) save(verified, result);
  return result;
}

async function main() {
  const option = { type: 'string' };
  const {
    values: { operation, input, preview, approved },
  } = parseArgs({
    options: {
      input: option,
      preview: option,
      approved: option,
      operation: { ...option, default: 'preview' },
    },
  });
  if (!input || !preview) throw Error('缺少文件');
  const raw = read(input);
  if (operation === 'preview') {
    const draft = projectNative(raw);
    save(preview, draft);
    console.log(
      '仅本地预览',
      draft.digest,
      draft.payload.body.results.length,
      '题',
      draft.payload.children.reduce((n, row) => n + row.nodes.length, 0),
      '个节点',
    );
    return;
  }
  if (!approved || raw.mode !== 'live' || !['results', 'traces', 'verify'].includes(operation))
    throw Error('缺少本轮授权或配置');
  const frozen = read(preview);
  if (
    frozen.digest !== approved ||
    fingerprint(frozen.payload) !== approved ||
    !isDeepStrictEqual(frozen, projectNative(raw))
  )
    throw Error('预览不匹配');
  const env = { ...(existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')) : {}), ...process.env };
  const cfg = traceSettings(env);
  const secrets = Object.entries(env)
    .filter(([name]) => /(?:_API_KEY|_TOKEN|_PASSWORD)$/u.test(name))
    .map(([, v]) => v)
    .filter(Boolean);
  const result = await publishNative({
    raw,
    preview: frozen,
    approved,
    operation,
    mode: cfg?.mode,
    key: cfg?.key,
    secrets,
    send: async (url, init) => {
      if (url.endsWith('/runs/query')) await wait(4500);
      return globalThis.fetch(url, init);
    },
  });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const known =
      /^(?:提交未确认(?: HTTP \d{3})?|预览不匹配|缺少文件|缺少本轮授权或配置|缺少已确认回执|子节点尚未全部核实|回执不匹配|回执摘要不一致|禁止外发的追踪字段|未通过出站校验|LangSmith 只读核验未完成(?:（HTTP \d{3}）)?，请凭回执核对。|LangSmith 回读与实验记录不一致，请保留回执核对。)$/u;
    console.error(
      '原生评测发布停止。',
      known.test(error.message) ? error.message : '请核对文件、配置与本地回执。禁止自动重发。',
    );
    process.exitCode = 1;
  });
}
