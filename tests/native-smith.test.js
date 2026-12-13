import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDeck, datasetHash } from '../evals/companions/dataset.js';
import { projectNative } from '../evals/companion-trace/smith-project.js';
import { publishNative } from '../evals/companion-trace/smith.js';

const cards = loadDeck();
const start = '2026-12-12T14:10:01.000Z',
  end = '2026-12-12T14:10:02.025Z';
function span(name, children = [], run_type = 'chain') {
  return {
    id: randomUUID(),
    name,
    children,
    run_type,
    start_time: start,
    end_time: end,
    inputs: {},
    outputs: {},
  };
}
function row(card) {
  const plan = span('reading.intent', [], 'llm');
  plan.inputs = { messages: [{ role: 'user', content: card.steps[0] }] };
  plan.outputs = { content: '{"scope":"current","queries":[]}' };
  const tool = span('mock.shelf.search', [], 'tool');
  tool.inputs = { query: '河东圃 春播' };
  tool.outputs = { hits: [{ number: 1, text: '80 粒豆种，发芽 60 粒' }] };
  const reply = span('reading.model', [], 'llm');
  reply.inputs = {
    thinking: { type: 'disabled' },
    messages: [{ role: 'user', content: JSON.stringify(tool.outputs) }],
  };
  reply.outputs = { content: '【事实】只有 1% [1]', usage: { input: 500, output: 8 } };
  const filter = span('evidence');
  filter.start_time = filter.end_time;
  filter.outputs = { index: 0, reason: 'unsupported', numbers: [1] };
  return {
    id: card.id,
    question: card.steps[0],
    root: span('reading.discussion', [span('intent', [plan]), tool, span('answer', [reply, filter])]),
    visible: ['本轮回答缺少可核对的引用。'],
    checks: [
      { stage: 'intent', key: '范围', status: 'pass', expected: 'current', actual: 'current' },
      { stage: 'reply', key: '原文支持', status: 'fail', expected: true, actual: false },
      { stage: 'reply', key: '独立思辨', status: 'review' },
    ],
  };
}
function report() {
  return {
    version: '035',
    mode: 'live',
    meta: {
      dataset: datasetHash,
      source: 'c',
      prompts: 'p',
      runner: 'r',
      model: 'deepseek-flash',
      ignored: 'private',
    },
    rows: [row(cards.find((c) => c.id === 'T10'))],
  };
}
function setup(raw = report()) {
  const workspace = mkdtempSync(join(tmpdir(), 'native-smith-035-'));
  const preview = projectNative(raw);
  const config = {
    raw,
    preview,
    workspace,
    mode: 'full',
    approved: preview.digest,
    key: 'synthetic-auth-value',
  };
  const dataset = {
    name: preview.payload.body.dataset_name,
    id: randomUUID(),
    tenant_id: randomUUID(),
    example_count: raw.rows.length,
  };
  const experiment = {
    name: preview.payload.body.experiment_name,
    id: randomUUID(),
    tenant_id: dataset.tenant_id,
    reference_dataset_id: dataset.id,
  };
  const roots = [],
    nodes = [],
    writes = [];
  const send = async (url, init) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, 'https://api.smith.langchain.com');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.headers['x-api-key'], config.key);
    assert.ok(!init.body?.includes(config.key));
    const message = init.body ? JSON.parse(init.body) : null;
    if (pathname === '/api/v1/datasets/upload-experiment') {
      writes.push('root');
      assert.deepEqual(message, preview.payload.body);
      for (const r of message.results) {
        const id = randomUUID();
        roots.push({
          id,
          session_id: experiment.id,
          reference_example_id: r.row_id,
          trace_id: id,
          parent_run_id: null,
          dotted_order: '20261212T141001000000Z' + id,
          inputs: r.inputs,
          outputs: r.actual_outputs,
          feedback_stats: Object.fromEntries(r.evaluation_scores.map((f) => [f.key, { avg: f.score, n: 1 }])),
        });
      }
      return Response.json({ dataset, experiment });
    }
    if (pathname === '/api/v1/datasets/' + dataset.id) return Response.json(dataset);
    if (pathname === '/api/v1/sessions/' + experiment.id) return Response.json(experiment);
    if (pathname === '/runs/batch') {
      writes.push('nodes');
      for (const node of message.post) {
        assert.equal(node.session_name, experiment.name);
        const parent = [...roots, ...nodes].find((p) => p.id === node.parent_run_id);
        assert.equal(node.trace_id, parent.trace_id);
        assert.ok(node.dotted_order.startsWith(parent.dotted_order + '.'));
        assert.ok(Date.parse(node.start_time) < Date.parse(node.end_time));
        nodes.push({ ...node, session_id: experiment.id });
      }
      return Response.json({ ok: true });
    }
    assert.equal(pathname, '/api/v1/runs/query');
    assert.deepEqual(message.session, [experiment.id]);
    const runs = message.is_root ? roots : nodes.filter((n) => message.id.includes(n.id));
    return Response.json({ runs });
  };
  const run = (operation, extra = {}) => publishNative({ ...config, send, operation, ...extra });
  return { run, preview, nodes, roots, writes, workspace };
}

test('035 AC-3 预览仅用 030 合成原题，真实缺测与拒答不计通过，模拟批次不能发布', async () => {
  const raw = report();
  raw.mode = 'dry';
  raw.rows = cards.map(row);
  raw.rows[0].checks = [{ stage: 'reply', key: '未到达', status: 'review' }];
  raw.rows[0].visible = [];
  const { preview, run, writes } = setup(raw),
    body = preview.payload.body;
  assert.equal(body.results.length, 96);
  assert.ok(!Object.hasOwn(body.experiment_metadata, 'ignored'));
  assert.deepEqual(body.results[0].evaluation_scores, [{ key: 'needs_review', score: 1 }]);
  assert.deepEqual(body.results[0].actual_outputs.visible, []);
  assert.equal(body.results[1].evaluation_scores.find((c) => c.key === 'badcase').score, 1);
  await assert.rejects(run('results'));
  assert.deepEqual(writes, []);
});

test('035 AC-1/3 提交原生实录，按根与实际层级绑定，时间窗口、评分、输出逐步复核并去重', async () => {
  const { run, nodes, writes, roots } = setup();
  await assert.rejects(run('traces'));
  await run('results');
  await run('traces');
  const result = await run('verify');
  assert.equal(result.children, 6);
  assert.equal(result.traces[0].traceId, roots[0].id);
  assert.equal(nodes[1].parent_run_id, nodes[0].id);
  assert.equal(nodes[4].parent_run_id, nodes[3].id);
  assert.equal(nodes[1].start_time, start);
  assert.equal(nodes[1].end_time, end);
  assert.equal(nodes[1].outputs.content, '{"scope":"current","queries":[]}');
  assert.equal(nodes[2].outputs.hits[0].number, 1);
  assert.equal(nodes[4].outputs.content, '【事实】只有 1% [1]');
  assert.equal(nodes[5].extra.metadata.end_time, end);
  assert.equal(Date.parse(nodes[5].end_time), Date.parse(end) + 1);
  await run('results');
  await run('traces');
  const expected = nodes[4].parent_run_id;
  nodes[4].parent_run_id = roots[0].id;
  await assert.rejects(run('verify'));
  nodes[4].parent_run_id = expected;
  nodes[5].outputs = { reason: 'accept' };
  await assert.rejects(run('verify'));
  assert.deepEqual(writes, ['root', 'nodes']);
});

test('035 AC-3 只读核验识别 UTC 微秒和空输入的服务表示，仍拒绝时钟及内容偏差', async () => {
  const { run, nodes, writes } = setup();
  await run('results');
  await run('traces');
  const [parent, plan] = nodes;
  assert.deepEqual(parent.inputs, {});
  parent.inputs = null;
  parent.start_time = '2026-12-12T14:10:01';
  parent.end_time = '2026-12-12T14:10:02.025000';
  assert.equal((await run('verify')).children, 6);
  for (const value of [
    '2026-12-12T14:10:02.025001',
    '2026-12-12T14:10:02.026000',
    '2026-12-12T14:10:02.025-08:00',
    'invalid',
    null,
  ]) {
    parent.end_time = value;
    await assert.rejects(run('verify'));
  }
  parent.end_time = end;
  delete parent.inputs;
  await assert.rejects(run('verify'));
  parent.inputs = {};
  parent.outputs = null;
  await assert.rejects(run('verify'));
  parent.outputs = {};
  plan.inputs = null;
  await assert.rejects(run('verify'));
  assert.deepEqual(writes, ['root', 'nodes']);
});

test('035 AC-3 非 full、无批准、正文漂移、敏感字段及错误时钟在发送前拒绝', async () => {
  const raw = report(),
    { run, writes, preview } = setup(raw);
  for (const args of [
    { mode: 'metrics' },
    { approved: '' },
    { preview: { ...preview, payload: {} } },
    { secrets: ['河东圃'] },
  ])
    await assert.rejects(run('results', args));
  raw.rows[0].visible.push('漂移');
  await assert.rejects(run('results'));
  assert.deepEqual(writes, []);
  for (const data of [
    { reasoning_content: 'private' },
    { text: '<think>private</think>' },
    { status: 'ok', key: 'private' },
    { error: 'raw' },
    { apiKey: 'raw' },
    { headers: {} },
    { key: 'raw' },
    { text: 'Bearer abcdefghijklmnop' },
    { text: '{"reasoning_content":"internal"}' },
    { text: '/Users/someone/private' },
    { nested: { token: 'raw' } },
  ]) {
    const r = report();
    r.rows[0].root.children[0].outputs = data;
    assert.throws(() => projectNative(r));
  }
  for (const alter of [
    (r) => r.rows.push(r.rows[0]),
    (r) => (r.rows[0].root.children[0].id = r.rows[0].root.id),
    (r) => (r.rows[0].root.children[0].start_time = '2024-04-12T00:00:00Z'),
    (r) => (r.rows[0].question = '个人问题'),
    (r) => (r.meta.dataset = 'other'),
    (r) => (r.rows[0].root.end_time = '2020-01-01T00:00:00Z'),
  ]) {
    const r = report();
    alter(r);
    assert.throws(() => projectNative(r));
  }
});

test('035 AC-3 未确认写入不再提交，日志仅留摘要，服务错误不披露', async () => {
  const { run, workspace, preview } = setup();
  let calls = 0;
  const send = async () => {
    calls++;
    throw Error('do-not-print');
  };
  await assert.rejects(run('results', { send }), /^(?:Error: )?提交未确认$/u);
  await assert.rejects(run('results', { send }));
  assert.equal(calls, 1);
  const dir = join(workspace, 'smith-native-' + preview.digest);
  const markers = readdirSync(dir);
  assert.equal(markers.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, markers[0]), 'utf8'))), ['hash']);
});
