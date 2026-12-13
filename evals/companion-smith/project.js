import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { manifest } from '../companion-live/batch.js';
import { datasetHash, loadDeck, fingerprint } from '../companions/dataset.js';
import { redactPayload } from '../../src/main/ai/observability/redaction.ts';
import { offlineRow } from './offline.js';

const sources = [
  [
    'companion-evaluation',
    'fec125ee2efd9a99febcbe3f87782a8ce57bc3ff7119899a495c0d3c75e78551',
    '032-offline-before',
  ],
  [
    'companion-regression/offline',
    'f83d37a04f990713d23867ae18838d4e445cdc9d8268180510a55d9282fcd68a',
    '033-offline-after',
  ],
  [
    'companion-regression/live',
    '65ddbd6e1cbf199631c00ebf22b4446c6271eb7175effea97fa8b79b48a7a0e4',
    '033-deepseek-flash',
  ],
];
export const datasetName = 'reading-companions-030-20261212';
export function stableId(label) {
  const hash = createHash('sha1')
    .update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex'))
    .update('urn:' + datasetName + ':' + label)
    .digest();
  hash[6] = (hash[6] & 15) | 80;
  hash[8] = (hash[8] & 63) | 128;
  return hash
    .subarray(0, 16)
    .toString('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.*)$/u, '$1-$2-$3-$4-$5');
}
const scores = (values) => Object.entries(values).map(([key, score]) => ({ key, score }));
const measured =
  '独立阶段补录。真实模型输入已冻结。工具在本地模拟，前置对话使用预设内容。未保存原始提案、过滤前草稿或逐步时钟。';
function liveRow(report, id, requests) {
  const rows = report.rows.filter((x) => x.id === id);
  const children = [];
  const checks = rows.flatMap((r) => r.checks);
  const failures = checks.filter((c) => c.status === 'fail');
  const flags = {
    measured: Number(rows.length > 0),
    needs_review: Number(checks.some((c) => c.status === 'review')),
  };
  if (rows.length) flags.badcase = Number(failures.length > 0);
  for (const stage of ['intent', 'tool', 'reply', 'guard']) {
    const tested = checks.filter((c) => c.stage === stage && c.status !== 'review');
    if (tested.length) flags[stage] = Number(!tested.some((c) => c.status === 'fail'));
  }
  const actions = rows.map((row) => {
    const { phase, index, sha, actor, question, plan, accesses, visible, checks } = row;
    const req = requests.get(sha);
    const { ms, usage, reason } = report.records.find((x) => x.sha === sha);
    const position = phase === 'intent' ? '规划' : '发言';
    const name = position + (index + 1) + (actor ? ' · ' + actor : '');
    const shared = req.refs.map((r) => r.id + '.' + r.phase + '.' + (r.index + 1));
    const call = { sha, ms, usage, reason, shared };
    if (failures.length) {
      children.push({
        name: name + ' · 冻结输入',
        run_type: 'chain',
        inputs: req.body,
        outputs: { ...call, record: '补录已知模型用量，原始生成文本未保存' },
      });
      if (phase === 'intent') {
        children.push({
          name: name + ' · 宿主解析',
          run_type: 'chain',
          inputs: { question },
          outputs: { plan: plan ?? '未取得有效规划' },
        });
        for (const access of accesses)
          children.push({
            name: '模拟 · ' + access.port,
            run_type: 'tool',
            inputs: access,
            outputs: { record: '已观察到调用，未保留该次端口原始返回值' },
          });
      } else {
        children.push({
          name: name + ' · 引用检查后',
          run_type: 'chain',
          inputs: { question, actor },
          outputs: { visible: visible ?? '未显示' },
        });
      }
      children.push({
        name: name + ' · 逐项核对',
        run_type: 'chain',
        inputs: { phase, index },
        outputs: { checks },
      });
    }
    return { phase, index, actor, question, plan, accesses, visible, call, checks };
  });
  const excluded = report.excluded.filter((e) => e.id === id);
  return {
    outputs: {
      observation: rows.length ? measured : '设备关闭，真实模型不适用',
      failures: failures.map((c) => c.key),
      actions,
      excluded,
    },
    scores: flags,
    children,
  };
}

function experiment([path, sha, name], requests) {
  const bytes = readFileSync(new URL('../../docs/validation/' + path + '/result.json', import.meta.url));
  if (createHash('sha256').update(bytes).digest('hex') !== sha) throw Error('历史报告不匹配');
  const report = JSON.parse(bytes);
  const live = report.mode === 'live';
  const at = live ? report.started : report.meta.created;
  const children = [];
  const results = loadDeck().map(
    ({ id, family, title, actors, steps, intent, required, forbidden, answer, review }) => {
      const row = live ? liveRow(report, id, requests) : offlineRow(report, id);
      if (row.children.length) children.push({ caseId: id, nodes: row.children });
      // Historical per-case wall times were not retained. Use a zero-duration
      // snapshot at the batch epoch. Only measured latencies appear in outputs.
      return {
        row_id: stableId(id),
        inputs: { id, family, title, actors, steps },
        expected_outputs: { intent, required, forbidden, answer, review },
        actual_outputs: row.outputs,
        evaluation_scores: scores(row.scores),
        run_name: 'companion.' + id,
        start_time: at,
        end_time: at,
      };
    },
  );
  const body = {
    dataset_name: datasetName,
    dataset_description: '030 阅读伙伴 96 题合成对照。相同题号配对，模拟和真实分开解读。',
    experiment_name: 'reading-companions-' + name + '-20261212',
    experiment_description:
      (live ? measured : '模拟生成与合成工具。') +
      ' badcase=1 表示有硬检查差异，阶段 1 表示该阶段未见硬差异。缺测不打分。时间为批次快照，非逐步耗时。',
    experiment_metadata: {
      version: name,
      datasetHash,
      reportHash: sha,
      source: report.meta.source,
      prompts: report.meta.prompts,
      ...(live ? { model: report.model, calls: report.calls, usage: report.usage } : {}),
    },
    experiment_start_time: at,
    experiment_end_time: live ? report.ended : at,
    results,
  };
  return { body, children };
}
export function assertSafe(payload, secrets = []) {
  const strings = [];
  JSON.stringify(payload, (k, v) => {
    if (
      /^(?:headers|authorization|credential|apikey|reasoning_content|errorMessage|stack|exception)$/iu.test(k)
    )
      throw Error('限制字段');
    if (typeof v === 'string') strings.push(v);
    return v;
  });
  for (let i = 0; i < strings.length; i += 2000) {
    const values = strings.slice(i, i + 2000);
    if (
      !isDeepStrictEqual(redactPayload({ values }, secrets), { values }) ||
      values.some((s) => /\/Users\/|offline-fixture/u.test(s))
    )
      throw Error('未通过出站校验');
  }
}
export function project() {
  const requests = new Map(manifest().requests.map((r) => [r.sha, r]));
  const payload = JSON.parse(JSON.stringify({ experiments: sources.map((s) => experiment(s, requests)) }));
  assertSafe(payload);
  return { payload, digest: fingerprint(payload) };
}
