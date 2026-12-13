import '../src/main/ai/observability/bootstrap.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { parseArgs } from 'node:util';
import { examples, datasetHash, datasetName } from './intent-dataset.js';
import { evaluateIntent } from './intent-score.js';

const { values } = parseArgs({
  options: {
    run: { type: 'string' },
    publish: { type: 'string' },
    verify: { type: 'string' },
    report: { type: 'string' },
  },
});
assert(Object.keys(values).length <= 1, '请分步选择运行、发布或核验。');
if (existsSync('.env') && !values.report && Object.keys(values).length) loadEnvFile('.env');
const configuredMode = process.env.READING_LANGSMITH_MODE;
process.env.READING_LANGSMITH_MODE = 'off';
const limit = 80;
const model = process.env.DEEPSEEK_MODEL;
const ids = examples.map((x) => x.inputs.id);
assert.equal(ids.length, new Set(ids).size);
for (const { inputs, outputs } of examples) {
  assert(inputs.question.trim() && outputs.group && typeof outputs.web === 'boolean');
  for (const pattern of outputs.topics) assert(!new RegExp(pattern, 'iu').test(''));
}
const digest = (value) => createHash('sha256').update(value).digest('hex');
const scoreHash = digest(readFileSync('evals/intent-score.js'));
const targetHash = digest(readFileSync('evals/intent-target.js'));
function sourceVersion() {
  const hash = createHash('sha256');
  for (const dir of ['src/main', 'src/shared', 'prompts']) {
    const files = readdirSync(dir, { recursive: true })
      .filter((name) => /\.(?:js|ts|cjs|py|md|json)$/u.test(name))
      .sort();
    for (const name of files)
      hash
        .update(join(dir, name))
        .update('\0')
        .update(readFileSync(join(dir, name)))
        .update('\0');
  }
  return hash.digest('hex');
}
console.log(
  datasetName,
  examples.length + ' 题，' + examples.filter((x) => !x.outputs.diagnostic).length + ' 题参与门槛判定',
);
if (values.run) {
  assert(model && process.env.DEEPSEEK_API_KEY, '请先配置评测模型。');
  const { runIntentCase } = await import('./intent-target.js');
  const experimentName = 'intent-' + model.replace(/[^a-z0-9_.-]/giu, '-') + '-' + randomUUID().slice(0, 8);
  const file = resolve(values.run);
  const metadata = {
    datasetHash,
    datasetName,
    scoreHash,
    targetHash,
    sourceHash: sourceVersion(),
    model,
    experimentName,
    limit,
    started: new Date().toISOString(),
  };
  writeFileSync(file, JSON.stringify(metadata) + '\n', { flag: 'wx', mode: 0o600 });
  let calls = 0;
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  function beforeModel() {
    if (calls >= limit) throw Error('已达本次模型预算。');
    calls++;
  }
  const ordered = examples.toSorted(
    (a, b) => Number(Boolean(a.outputs.diagnostic)) - Number(Boolean(b.outputs.diagnostic)),
  );
  for (const example of ordered) {
    const start = Date.now();
    const observation = await runIntentCase(example.inputs, { beforeModel, signal: stop.signal });
    const row = evaluateIntent(example, observation, start, Date.now());
    appendFileSync(file, JSON.stringify({ ...row, observation }) + '\n');
    console.log(row.id, row.actual.route, calls, observation.error ?? row.actual.failures.join(','));
    if (!row.actual.route || (row.id === 'R01' && observation.error === 'planning_failed'))
      throw Error('首题未取得可用规划，已保留现场。');
  }
  assert.equal(sourceVersion(), metadata.sourceHash, '运行时产品代码变更，请保留该轮记录单独检查。');
} else if (values.report) {
  const { renderIntentReport } = await import('./intent-report.js');
  const [meta, ...data] = readFileSync(values.report, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert(meta.datasetHash === datasetHash && meta.scoreHash === scoreHash && meta.targetHash === targetHash);
  writeFileSync(values.report + '.md', renderIntentReport(meta, data));
  console.log('逐题报告', values.report + '.md');
} else if (values.publish || values.verify) {
  const { publishIntent, verifyIntent } = await import('./intent-langsmith.js');
  const file = resolve(values.publish ?? values.verify);
  const receiptPath = file + '.receipt.json';
  if (values.publish) {
    const [meta, ...data] = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert(
      meta.datasetHash === datasetHash && meta.scoreHash === scoreHash && meta.targetHash === targetHash,
    );
    assert(!existsSync(receiptPath), '已发布，请使用 --verify。');
    const rows = data.map(({ id, observation, start, end }) => {
      const example = examples.find((x) => x.inputs.id === id);
      assert(example && observation && !observation.simulated);
      const row = evaluateIntent(example, observation, start, end);
      // Separate exploratory feedback keys so LangSmith also uses the 61 formal rows as its denominator.
      if (example.outputs.diagnostic) {
        const key = (name) => 'diagnostic_' + name;
        row.scores = Object.fromEntries(
          Object.entries(row.scores).map(([name, score]) => [key(name), score]),
        );
        row.actual.failures = row.actual.failures.map(key);
      }
      return row;
    });
    const { summarizeIntent } = await import('./intent-report.js');
    const { summary } = summarizeIntent(data);
    const receipt = await publishIntent(
      { datasetName, experimentName: meta.experimentName, examples, rows, summary },
      configuredMode,
    );
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
    console.log(receipt);
  } else {
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    console.log(await verifyIntent(receipt, configuredMode));
  }
}
