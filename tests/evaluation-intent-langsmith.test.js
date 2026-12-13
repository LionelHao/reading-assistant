import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { examples, datasetName } from '../evals/intent-dataset.js';
import { publishIntent, verifyIntent } from '../evals/intent-langsmith.js';

function fixture(t) {
  const env = process.env;
  process.env = { READING_LANGSMITH_MODE: 'off', LANGSMITH_API_KEY: 'mock-publish-credential' };
  t.after(() => {
    process.env = env;
  });
  const datasetId = randomUUID(),
    experimentId = randomUUID();
  const bodies = [];
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.smith.langchain.com/api/v1/datasets/upload-experiment');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-api-key'], 'mock-publish-credential');
    assert.doesNotMatch(options.body, /mock-publish-credential|PRIVATE_SAMPLE/);
    const body = JSON.parse(options.body);
    bodies.push(body);
    return Response.json({
      dataset: { id: datasetId, name: body.dataset_name },
      experiment: { id: experimentId, reference_dataset_id: datasetId, name: body.experiment_name },
    });
  });
  const experiment = {
    datasetName,
    experimentName: 'desktop-intent-1',
    examples: structuredClone(examples),
    rows: examples.map(({ inputs }, i) => ({
      id: inputs.id,
      start: 1700000000000 + 1000 * i,
      end: 1700000000100 + 1000 * i,
      actual: {
        route: 'hybrid_shelf',
        sources: ['shelf', 'projects'],
        failures: [],
        plannerHistory: false,
        modelCalls: 1,
        queries: ['PRIVATE_SAMPLE'],
        reply: 'PRIVATE_SAMPLE',
      },
      trace: { error: 'PRIVATE_SAMPLE' },
      scores: { exact: 1, partial: 2 / 3 },
    })),
    summary: { overall: 2 / 3 },
  };
  return { datasetId, experimentId, experiment, request, bodies };
}

test('LangSmith 意图实验只传定稿题集、路由投影和有界评分，重复评测复用题号', async (t) => {
  const { datasetId, experimentId, experiment, bodies } = fixture(t);
  const receipt = await publishIntent(experiment, 'full');
  assert.deepEqual(receipt, {
    datasetId,
    experimentId,
    datasetName: experiment.datasetName,
    experimentName: experiment.experimentName,
  });
  const [body] = bodies;
  assert.equal(body.results.length, examples.length);
  assert.equal(new Set(body.results.map((row) => row.row_id)).size, examples.length);
  assert.deepEqual(body.summary_experiment_scores, [{ key: 'overall', score: 0.6667 }]);
  assert.deepEqual(body.results[0].evaluation_scores, [
    { key: 'exact', score: 1 },
    { key: 'partial', score: 0.6667 },
  ]);
  assert.deepEqual(body.results[0].actual_outputs, {
    route: 'hybrid_shelf',
    sources: ['shelf', 'projects'],
    failures: [],
    plannerHistory: false,
    modelCalls: 1,
  });
  for (const [i, row] of body.results.entries()) {
    assert.match(row.row_id, /^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
    assert.deepEqual(row.inputs, examples[i].inputs);
    assert.deepEqual(row.expected_outputs, examples[i].outputs);
  }
  await publishIntent(
    { ...experiment, experimentName: 'desktop-intent-2', rows: experiment.rows.toReversed() },
    'full',
  );
  assert.deepEqual(bodies[1].results, body.results);
  assert.equal(process.env.READING_LANGSMITH_MODE, 'off');
});

test('未获授权、篡改题集、缺题、重复、非法评分与凭据冲突均在发送前拒绝', async (t) => {
  const { experiment, request } = fixture(t);
  for (const mode of ['metrics', undefined, 'off', 'FULL']) {
    await assert.rejects(publishIntent(experiment, mode), /full/);
  }
  for (const alter of [
    (data) => {
      data.examples[0].inputs.selection = 'PRIVATE_SAMPLE';
    },
    (data) => {
      data.examples[0].outputs.extra = { reply: 'PRIVATE_SAMPLE' };
    },
    (data) => {
      data.rows[1].id = data.rows[0].id;
    },
    (data) => {
      data.rows.pop();
    },
    (data) => {
      data.rows[0].scores.exact = 1.5;
    },
    (data) => {
      data.summary.overall = NaN;
    },
    (data) => {
      data.rows[0].end = 0;
    },
    (data) => {
      data.rows[0].actual.sources = ['PRIVATE_SAMPLE'];
    },
    (data) => {
      data.rows[0].scores['mock-publish-credential'] = 1;
    },
    (data) => {
      data.rows[0].actual.failures = ['PRIVATE_SAMPLE'];
    },
    (data) => {
      data.rows[0].actual.route = 'PRIVATE_SAMPLE 超长模型文字';
    },
  ]) {
    const data = structuredClone(experiment);
    alter(data);
    await assert.rejects(publishIntent(data, 'full'), (e) => !e.message.includes('PRIVATE_SAMPLE'));
  }
  delete process.env.LANGSMITH_API_KEY;
  await assert.rejects(publishIntent(experiment, 'full'), /full/);
  assert.equal(request.mock.callCount(), 0);
});

test('LangSmith 写入失败不暴露原始错误或发起重试，并核验返回的实验和题集', async (t) => {
  const { experiment, request } = fixture(t);
  request.mock.mockImplementationOnce(async () => new Response('PRIVATE_SAMPLE', { status: 403 }));
  await assert.rejects(
    publishIntent(experiment, 'full'),
    (e) => /403/.test(e.message) && !e.message.includes('PRIVATE_SAMPLE'),
  );
  request.mock.mockImplementationOnce(async () =>
    Response.json({
      dataset: { name: experiment.datasetName, id: randomUUID() },
      experiment: { name: experiment.experimentName, id: randomUUID(), reference_dataset_id: randomUUID() },
    }),
  );
  await assert.rejects(publishIntent(experiment, 'full'), /未确认写入/);
  assert.equal(request.mock.callCount(), 2);
});

test('按回执只读核对 LangSmith 题集、实验及反馈，统计缺失保留未知', async (t) => {
  const { experiment, request } = fixture(t);
  const receipt = await publishIntent(experiment, 'full');
  const tenant_id = randomUUID();
  const dataset = {
    id: receipt.datasetId,
    name: receipt.datasetName,
    tenant_id,
    example_count: examples.length,
  };
  const session = {
    id: receipt.experimentId,
    name: receipt.experimentName,
    tenant_id,
    reference_dataset_id: receipt.datasetId,
    run_count: examples.length,
    feedback_stats: { exact: { avg: 0.98, comment: 'PRIVATE_SAMPLE' }, partial: { avg: 0.5 } },
  };
  request.mock.mockImplementation(async (url, options) => {
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://api.smith.langchain.com');
    if (parsed.pathname === '/datasets/' + dataset.id) return Response.json(dataset);
    assert.equal(parsed.pathname, '/sessions/' + session.id);
    assert.equal(parsed.searchParams.get('include_stats'), 'true');
    return Response.json(session);
  });
  const result = await verifyIntent(receipt, 'full');
  assert.equal(result.runCount, examples.length);
  assert.equal(result.exampleCount, examples.length);
  assert.deepEqual(result.feedbackAverages, { exact: 0.98, partial: 0.5 });
  assert.deepEqual(result.feedbackKeys, ['exact', 'partial']);
  assert.ok(result.experimentUrl.includes(receipt.experimentId));
  assert.ok(result.datasetUrl.endsWith(receipt.datasetId));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SAMPLE/);
  delete session.run_count;
  delete session.feedback_stats;
  assert.equal((await verifyIntent(receipt, 'full')).runCount, null);
  session.tenant_id = randomUUID();
  await assert.rejects(verifyIntent(receipt, 'full'), /未能从 LangSmith 核对/);
  await assert.rejects(verifyIntent({ ...receipt, experimentId: '../untrusted' }, 'full'), /回执无效/);
  assert.equal(request.mock.callCount(), 7);
});
