import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { examples } from '../evals/intent-dataset.js';
import { publishIntent, publishWorkshopIntent } from '../evals/intent-langsmith.js';
import {
  publishWorkshop,
  workshopExamples,
  workshopExperiment,
  workshopName,
} from '../evals/intent-workshop.js';

const before = 'specs/022-intent-quality/round-5.jsonl';
const folder = 'specs/023-local-priority/';
const receipt = (stage) => folder + 'lab-' + stage + '.receipt.json';
const original = readFileSync(before, 'utf8').trim().split('\n').map(JSON.parse);

function fixture(t) {
  const previous = process.cwd();
  const env = process.env;
  const dir = mkdtempSync(join(tmpdir(), 'intent-workshop-'));
  t.after(() => {
    process.chdir(previous);
    process.env = env;
    rmSync(dir, { recursive: true });
  });
  process.chdir(dir);
  mkdirSync('specs/022-intent-quality', { recursive: true });
  mkdirSync(folder, { recursive: true });
  process.env = { READING_LANGSMITH_MODE: 'full', LANGSMITH_API_KEY: 'mock-workshop-secret' };
  const records = structuredClone(original);
  const save = () => writeFileSync(before, records.map((r) => JSON.stringify(r)).join('\n'));
  save();
  // No new model evaluation here. Use the same checked record to test pairing and deduplication.
  writeFileSync(folder + 'round-6.jsonl', readFileSync(before));
  const datasetId = randomUUID();
  const bodies = [];
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.smith.langchain.com/api/v1/datasets/upload-experiment');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-api-key'], 'mock-workshop-secret');
    assert.doesNotMatch(
      options.body,
      /mock-workshop-secret|PRIVATE_SAMPLE|observation|proposedQueries|localQuery|webQuery/u,
    );
    const body = JSON.parse(options.body);
    bodies.push(body);
    return Response.json({
      dataset: { id: datasetId, name: body.dataset_name },
      experiment: { id: randomUUID(), name: body.experiment_name, reference_dataset_id: datasetId },
    });
  });
  return { request, bodies, records, save };
}

test('教学题集沿用四题输入与评分，两次导入按相同题号配对且回执禁止重复上传', async (t) => {
  const { request, bodies, records, save } = fixture(t);
  const ids = ['N07', 'W05', 'W07', 'C05'];
  assert.deepEqual(
    workshopExamples.map(({ inputs }) => inputs.id),
    ids,
  );
  assert.deepEqual(
    workshopExamples.map(({ outputs: o }) => [o.local, o.web, o.clarify, o.webCalls]),
    [
      ['projects', false, false, 0],
      ['projects', true, false, 1],
      ['none', true, false, 2],
      ['clarify', false, true, 0],
    ],
  );
  records.find((r) => r.id === 'N07').observation.reply = 'PRIVATE_SAMPLE';
  save();
  assert.equal(workshopExperiment('before').summary.pass, 0.75);
  assert.equal(request.mock.callCount(), 0);
  for (const stage of ['before', 'after']) {
    const result = await publishWorkshop(stage);
    assert.deepEqual(JSON.parse(readFileSync(receipt(stage), 'utf8')), result);
    assert.equal(result.datasetName, workshopName);
    assert.equal(result.experimentName, 'lab-' + stage + '-' + original[0].experimentName.slice(-8));
    await assert.rejects(publishWorkshop(stage), /未重复上传/u);
    const body = bodies.at(-1);
    assert.match(body.experiment_description, /复用正式评测/u);
    assert.deepEqual(body.summary_experiment_scores, [{ key: 'pass', score: 0.75 }]);
    assert.equal(body.results.length, 4);
    for (const [i, row] of body.results.entries()) {
      const ref = examples.find((e) => e.inputs.id === ids[i]);
      const record = original.find((r) => r.id === ids[i]);
      assert.deepEqual(row.inputs, ref.inputs);
      assert.deepEqual(row.expected_outputs.topics, ref.outputs.topics);
      assert.deepEqual(row.actual_outputs, record.actual);
      assert.deepEqual(
        Object.fromEntries(row.evaluation_scores.map(({ key, score }) => [key, score])),
        record.scores,
      );
    }
  }
  assert.equal(request.mock.callCount(), 2);
  assert.deepEqual(bodies[0].results, bodies[1].results);
  assert.equal(new Set(bodies[0].results.map((r) => r.row_id)).size, 4);
});

test('练习拒绝非 full、题面或评分篡改、不完整记录与跨数据集写入', async (t) => {
  const { request, records, save } = fixture(t);
  for (const mode of ['off', 'metrics', 'FULL', '']) {
    process.env.READING_LANGSMITH_MODE = mode;
    await assert.rejects(publishWorkshop('before'), /full/u);
  }
  process.env.READING_LANGSMITH_MODE = 'full';
  const experiment = workshopExperiment('before');
  await assert.rejects(publishIntent(experiment, 'full'));
  await assert.rejects(publishWorkshopIntent(experiment, 'metrics'));
  for (const alter of [
    (data) => (data.examples[0].inputs.question = 'PRIVATE_SAMPLE'),
    (data) => (data.rows[0].scores.PRIVATE_SAMPLE = 1),
    (data) => (data.experimentName = 'lab-before-PRIVATE_SAMPLE'),
    (data) => (data.datasetName = 'other-dataset'),
  ]) {
    const data = structuredClone(experiment);
    alter(data);
    await assert.rejects(publishWorkshopIntent(data, 'full'));
  }
  for (const alter of [
    (data) => (data[0].scoreHash = 'old'),
    (data) => (data[1].observation.simulated = true),
    (data) => (data.find((r) => r.id === 'N07').scores.pass = 1),
    (data) => (data.find((r) => r.id === 'W05').actual.webCalls = 0),
    (data) => data.pop(),
  ]) {
    records.splice(0, records.length, ...structuredClone(original));
    alter(records);
    save();
    await assert.rejects(publishWorkshop('before'), /复算检查/u);
  }
  assert.equal(existsSync(receipt('before')), false);
  assert.equal(request.mock.callCount(), 0);
});

test('远端状态不明时保留待核对标志，不能重发或泄露原始异常', async (t) => {
  const { request } = fixture(t);
  request.mock.mockImplementationOnce(async () => {
    throw new Error('PRIVATE_SAMPLE');
  });
  await assert.rejects(
    publishWorkshop('before'),
    (e) => /未确认/u.test(e.message) && !e.message.includes('PRIVATE_SAMPLE'),
  );
  assert.equal(
    JSON.parse(readFileSync(receipt('before'), 'utf8')).pending,
    workshopExperiment('before').experimentName,
  );
  await assert.rejects(publishWorkshop('before'), /未重复上传/u);
  assert.equal(request.mock.callCount(), 1);
});
