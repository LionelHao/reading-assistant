import { createHash } from 'node:crypto';
import { z } from 'zod';
import { datasetHash, fingerprint, loadDeck } from '../companions/dataset.js';
import { assertSafe } from '../companion-smith/project.js';

const label = z.string().min(1).max(192);
const span = z.object({
  id: z.uuid(),
  name: label,
  run_type: z.enum(['chain', 'llm', 'tool', 'retriever']),
  start_time: z.iso.datetime(),
  end_time: z.iso.datetime(),
  inputs: z.record(z.string(), z.json()),
  outputs: z.record(z.string(), z.json()),
  get children() {
    return z.array(span).max(999);
  },
});
const check = z.object({
  stage: z.enum(['intent', 'reply', 'tool', 'guard']),
  key: label,
  expected: z.json().optional(),
  actual: z.json().optional(),
  status: z.enum(['pass', 'fail', 'review']),
});
const reportSchema = z.object({
  mode: z.enum(['dry', 'live']),
  version: z.literal('035'),
  meta: z.object({
    dataset: z.literal(datasetHash),
    source: label,
    prompts: label,
    runner: label,
    model: label,
  }),
  rows: z
    .array(
      z.object({
        id: label,
        question: z.string(),
        checks: z.array(check),
        visible: z.array(z.string()),
        root: span,
      }),
    )
    .min(1)
    .max(96),
});

// The same credential scrubber applies to nested JSON in message bodies. Do
// not silently change payloads: a preview must match the later upload exactly.
function checkProjection(payload, secrets) {
  const keys = new Set();
  JSON.stringify(payload, function (k, v) {
    const key = k.toLowerCase().replace(/[-_\s.]/gu, '');
    if (
      /^(?:__proto__|prototype|constructor|toJSON)$/u.test(k) ||
      /(?:apikey|authorization|password|passwd|secret|token|credentials?|cookie|headers|reasoning(?:content|details)?|chainofthought|stack|traceback|exception|errormessage|rawerror|privatekey|signingkey)$/u.test(
        key,
      ) ||
      /^(?:auth|bearer|error|cause|pwd|sessionid|environment|env|config|hostconfig|stacktrace|errors|traceback|exceptionmessage|accesskey|passphrase)$/u.test(
        key,
      ) ||
      (key === 'key' &&
        !(
          (Object.hasOwn(this, 'score') && Object.keys(this).length === 2) ||
          (Object.hasOwn(this, 'stage') && Object.hasOwn(this, 'status'))
        )) ||
      (key === 'thinking' && v?.type !== 'disabled') ||
      (typeof v === 'string' &&
        /(?:\/(?:home|tmp|private|var)\/|[A-Z]:\\|<\/?(?:think|analysis|reasoning)>|["'](?:reasoning_content|reasoning|rawError|headers|api_key)["']\s*:|(?:^|\n)\s*(?:\w*Error:|at\s+\S+\s+\())/iu.test(
          v,
        ))
    )
      throw Error('禁止外发的追踪字段');
    if (k) keys.add(k);
    return v;
  });
  assertSafe({ payload, fields: [...keys] }, secrets);
}

function externalId(batch, local) {
  // Use per-batch UUIDs to prevent reparenting a previous trace if its
  // original local identifiers are reused in a different approved batch.
  const bytes = createHash('sha1')
    .update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex'))
    .update('urn:companion-trace:' + batch + ':' + local)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, '$1-$2-$3-$4-$5');
}
function feedback(checks) {
  const graded = checks.filter((c) => c.status !== 'review');
  const scores = { needs_review: Number(!checks.length || checks.some((c) => c.status === 'review')) };
  if (graded.length) scores.badcase = Number(graded.some((c) => c.status === 'fail'));
  for (const stage of new Set(graded.map((c) => c.stage))) {
    scores[stage] = Number(!graded.some((c) => c.stage === stage && c.status === 'fail'));
  }
  return Object.entries(scores).map(([key, score]) => ({ key, score }));
}

// The API rejects empty windows. Keep the measured times explicitly and
// widen only the display window, including the parent of a zero-length leaf.
function windowEnd(node) {
  const start = Date.parse(node.start_time),
    end = Date.parse(node.end_time);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw Error('非法节点时间');
  return Math.max(end, start + 1, ...node.children.map(windowEnd));
}
function projection(row, card, context) {
  const { id, root, checks, question, visible } = row;
  if (!card || question !== card.steps[0] || root.run_type !== 'chain' || context.cases.has(id))
    throw Error('题号或原问不匹配');
  context.cases.add(id);
  const nodes = [];
  function visit(node, parent, order, index, depth) {
    if (context.seen.has(node.id) || depth > 32) throw Error('节点标识重复或层级异常');
    context.seen.add(node.id);
    const { id: localId, start_time, end_time, inputs, outputs, name, run_type } = node;
    const measured = { localId, start_time, end_time };
    const remoteId = externalId(context.batch, localId);
    let path = order;
    if (parent) {
      const stamp =
        new Date(start_time).toISOString().replace(/[-:.Z]/gu, '') + String(index).padStart(3, '0') + 'Z';
      path = order + '.' + stamp + remoteId;
      nodes.push({
        id: remoteId,
        trace_id: '$root',
        parent_run_id: parent,
        dotted_order: path,
        session_name: context.name,
        name,
        run_type,
        start_time,
        end_time: new Date(windowEnd(node)).toISOString(),
        inputs,
        outputs,
        extra: { metadata: measured },
      });
    }
    node.children.forEach((child, i) => {
      if (
        Date.parse(child.start_time) < Date.parse(start_time) ||
        Date.parse(child.end_time) > Date.parse(end_time)
      )
        throw Error('节点不在父级时间内');
      visit(child, parent ? remoteId : '$root', path, i, depth + 1);
    });
  }
  visit(root, null, '$order', 0, 0);
  const { intent, required, forbidden, answer, review } = card;
  const result = {
    row_id: externalId(context.batch, root.id),
    inputs: { id, question, request: root.inputs },
    expected_outputs: { intent, required, forbidden, answer, review },
    actual_outputs: {
      visible,
      checks,
      outcome: root.outputs,
      measured: { localId: root.id, start_time: root.start_time, end_time: root.end_time },
    },
    evaluation_scores: feedback(checks),
    run_name: root.name,
    start_time: root.start_time,
    end_time: new Date(windowEnd(root)).toISOString(),
  };
  return { result, trace: { caseId: id, nodes } };
}

export function projectNative(raw, secrets = []) {
  const report = reportSchema.parse(raw);
  const batch = fingerprint(report);
  const suffix = batch.slice(0, 10);
  const deck = new Map(loadDeck().map((card) => [card.id, card]));
  const context = {
    batch,
    name: 'companion-native-035-' + report.mode + '-' + suffix,
    seen: new Set(),
    cases: new Set(),
  };
  const rows = report.rows.map((row) => projection(row, deck.get(row.id), context));
  const results = rows.map((r) => r.result);
  const body = {
    dataset_name: 'reading-companions-035-' + suffix,
    dataset_description: '030 阅读伙伴合成题。工具使用本地合成资料。按题关联真实执行时采集的子步骤。',
    experiment_name: context.name,
    experiment_description:
      (report.mode === 'live' ? '真实生成，模拟工具。' : '模拟演练。') +
      ' badcase=1 表示存在硬差异，分项 1 表示可判部分无硬差异。待复核与缺测不计通过。measured 与子节点 metadata 保留原始时间，界面最短窗口 1 毫秒。',
    experiment_metadata: { ...report.meta, batch, mode: report.mode, version: report.version },
    experiment_start_time: new Date(Math.min(...results.map((r) => Date.parse(r.start_time)))).toISOString(),
    experiment_end_time: new Date(Math.max(...results.map((r) => Date.parse(r.end_time)))).toISOString(),
    results,
  };
  const payload = {
    destination: 'https://api.smith.langchain.com',
    binding: '每题的 $root 与 $order 仅由该题回读验证的根运行 UUID 和顺序替换。',
    body,
    children: rows.map((r) => r.trace),
  };
  checkProjection(payload, secrets);
  return { digest: fingerprint(payload), payload };
}

export function bindNative(payload, roots) {
  const index = new Map(roots.map((root) => [root.caseId, root]));
  return payload.children.flatMap(({ caseId, nodes }) => {
    const root = index.get(caseId);
    if (!root || root.trace_id !== root.id || !root.dotted_order.endsWith(root.id))
      throw Error('无法关联根节点');
    return nodes.map((node) => ({
      ...node,
      trace_id: root.id,
      parent_run_id: node.parent_run_id === '$root' ? root.id : node.parent_run_id,
      dotted_order: root.dotted_order + node.dotted_order.slice('$order'.length),
    }));
  });
}
