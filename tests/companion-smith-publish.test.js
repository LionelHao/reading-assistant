import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publish, batchId, confirmed } from '../evals/companion-smith/publish.js';
import { assertSafe, datasetName } from '../evals/companion-smith/project.js';

const dir = () => mkdtempSync(join(tmpdir(), 'companion-034-'));
const settings = { key: 'fixture-private-034', mode: 'full', approval: batchId };
test('034 无授权、非 full 和凭据字段拒绝，清单不含密钥', () => {
  for (const [approval, mode] of [
    [null, 'full'],
    [batchId, 'off'],
    [batchId, 'metrics'],
  ])
    assert.throws(() => confirmed(approval, mode, []));
  for (const input of [
    { text: 'fixture-private-034' },
    { authorization: 'secret' },
    { text: 'Bearer abcdefghijklmnopqrstuvwxyz' },
  ])
    assert.throws(() => assertSafe(input, [settings.key]));
});

test('034 模拟导入、核对 288 行和 459 个子节点，二次执行不重发，模型无调用', async () => {
  const dataset = { id: randomUUID(), name: datasetName, example_count: 96, tenant_id: randomUUID() };
  const experiments = new Map(),
    nodes = new Map(),
    batches = [];
  const payload = confirmed(batchId, 'full', []);
  async function send(url, init) {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, 'https://api.smith.langchain.com');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['x-api-key'], settings.key);
    assert.ok(!init.body?.includes(settings.key));
    const body = init.body ? JSON.parse(init.body) : null;
    if (pathname === '/api/v1/datasets/upload-experiment') {
      assert.equal(init.method, 'POST');
      const example = payload.experiments.find((e) => e.body.experiment_name === body.experiment_name);
      assert.ok(body.experiment_start_time < body.experiment_end_time);
      const expected = structuredClone(example.body);
      if (expected.experiment_start_time === expected.experiment_end_time)
        expected.experiment_end_time = new Date(Date.parse(expected.experiment_start_time) + 1).toISOString();
      for (const row of expected.results)
        row.end_time = new Date(Date.parse(row.start_time) + 1).toISOString();
      assert.deepEqual(body, expected);
      const experiment = {
        id: randomUUID(),
        reference_dataset_id: dataset.id,
        tenant_id: dataset.tenant_id,
        name: body.experiment_name,
        run_count: 0,
      };
      const roots = body.results.map((r) => {
        const id = randomUUID();
        return {
          id,
          session_id: experiment.id,
          trace_id: id,
          inputs: r.inputs,
          outputs: r.actual_outputs,
          reference_example_id: r.row_id,
          dotted_order: '20261212T120000000000Z' + id,
          feedback_stats: Object.fromEntries(r.evaluation_scores.map((f) => [f.key, { avg: f.score }])),
        };
      });
      experiments.set(experiment.id, { experiment, roots, example });
      return Response.json({ dataset, experiment });
    }
    if (pathname === '/runs/batch') {
      batches.push(body);
      assert.deepEqual(body.patch, []);
      assert.ok(body.post.length <= 50);
      for (const n of body.post) {
        const e = [...experiments.values()].find((x) => x.experiment.name === n.session_name);
        const parent = e.roots.find((r) => r.id === n.parent_run_id);
        assert.equal(n.trace_id, parent.id);
        assert.ok(n.dotted_order.startsWith(parent.dotted_order + '.'));
        const expected = e.example.children.find((x) => x.caseId === parent.inputs.id);
        assert.ok(
          expected.nodes.some(
            (x) =>
              JSON.stringify(x.inputs) === JSON.stringify(n.inputs) &&
              JSON.stringify(x.outputs) === JSON.stringify(n.outputs),
          ),
        );
        assert.ok(!nodes.has(n.id));
        nodes.set(n.id, { ...n, session_id: e.experiment.id });
      }
      return Response.json({ ok: true });
    }
    if (pathname === '/api/v1/datasets/' + dataset.id) return Response.json(dataset);
    if (pathname.startsWith('/api/v1/sessions/'))
      return Response.json(experiments.get(pathname.split('/').at(-1)).experiment);
    assert.equal(pathname, '/api/v1/runs/query');
    return Response.json({
      runs: body.is_root ? experiments.get(body.session[0]).roots : body.id.map((id) => nodes.get(id)),
    });
  }
  const config = { ...settings, dir: dir(), send };
  await assert.rejects(publish({ ...config, operation: 'verify' }));
  for (const operation of ['results', 'traces', 'results', 'traces']) await publish({ ...config, operation });
  const receipts = await publish({ ...config, operation: 'verify' });
  assert.deepEqual(
    receipts.map((r) => [r.rows, r.children]),
    [
      [96, 35],
      [96, 0],
      [96, 424],
    ],
  );
  assert.equal(experiments.size, 3);
  assert.equal(nodes.size, 459);
  assert.equal(batches.length, 10);
  // A run reparented under a different, otherwise valid case is not a match.
  const swapped = nodes.values().next().value;
  swapped.parent_run_id = randomUUID();
  await assert.rejects(publish({ ...config, operation: 'verify' }), /回读与实验记录不一致/u);
});

test('034 回执丢失不自动补发，不显示原始错误', async () => {
  let attempts = 0;
  const config = {
    ...settings,
    operation: 'results',
    dir: dir(),
    send: async () => {
      attempts++;
      throw Error('untrusted');
    },
  };
  await assert.rejects(publish(config), /写入未确认/u);
  await assert.rejects(publish(config));
  assert.equal(attempts, 1);
});
