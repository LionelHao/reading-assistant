import '../src/main/ai/observability/bootstrap.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { pathToFileURL } from 'node:url';
import { traceSettings } from '../src/main/ai/observability/transport.ts';
import { datasetHash, datasetName, examples } from './intent-dataset.js';
import { publishWorkshopIntent } from './intent-langsmith.js';
import { summarizeIntent } from './intent-report.js';

export const workshopName = 'reading-intent-lab-20261211';
export const workshopExamples = ['N07', 'W05', 'W07', 'C05'].map((id) => {
  const { inputs, outputs } = examples.find((example) => example.inputs.id === id);
  const { local, web, topics, minWeb } = outputs;
  // Keep the target count teachable. The frozen web_budget scorer allows 2–3 distinct
  // public queries on a multi-topic request, regardless of the label shown here.
  return structuredClone({
    inputs,
    outputs: { local, web, topics, clarify: local === 'clarify', webCalls: minWeb ?? Number(web) },
  });
});

const folder = 'specs/023-local-priority/';
const files = { before: 'specs/022-intent-quality/round-5.jsonl', after: folder + 'round-6.jsonl' };
const digest = (file) =>
  createHash('sha256')
    .update(readFileSync(new URL(file, import.meta.url)))
    .digest('hex');

export function workshopExperiment(stage) {
  if (!Object.hasOwn(files, stage)) throw new Error('请选择 before 或 after。');
  try {
    const [meta, ...data] = readFileSync(files[stage], 'utf8').trim().split('\n').map(JSON.parse);
    if (
      meta.datasetName !== datasetName ||
      meta.datasetHash !== datasetHash ||
      meta.scoreHash !== digest('./intent-score.js') ||
      meta.targetHash !== digest('./intent-target.js') ||
      meta.model !== 'deepseek-flash' ||
      !/^intent-deepseek-flash-[0-9a-f]{8}$/u.test(meta.experimentName) ||
      data.some((row) => row.observation.simulated)
    )
      throw new Error();
    // Re-score the entire 63-row record before projecting the four classroom examples.
    // summarizeIntent checks both the behavior and the individual scores against the observation.
    const { all } = summarizeIntent(data);
    const rows = workshopExamples.map(({ inputs }) => {
      const { id, start, end, actual, scores } = all.find((row) => row.id === inputs.id);
      return { id, start, end, actual, scores };
    });
    return {
      datasetName: workshopName,
      experimentName: 'lab-' + stage + '-' + meta.experimentName.slice(-8),
      examples: structuredClone(workshopExamples),
      rows,
      summary: { pass: rows.filter((row) => row.scores.pass === 1).length / rows.length },
    };
  } catch {
    throw new Error('正式实验记录缺失或未通过完整性和逐题复算检查。');
  }
}

export async function publishWorkshop(stage) {
  if (traceSettings()?.mode !== 'full') throw new Error('练习实验需要显式 full 模式和有效配置。');
  const experiment = workshopExperiment(stage);
  const path = folder + 'lab-' + stage + '.receipt.json';
  // Reserve before the single POST. A lost response could mean the write succeeded.
  try {
    writeFileSync(path, JSON.stringify({ pending: experiment.experimentName }) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
  } catch {
    throw new Error('无法新建回执。请先核对已有回执和同名实验，未重复上传。');
  }
  const receipt = await publishWorkshopIntent(experiment, process.env.READING_LANGSMITH_MODE);
  writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, stage, ...extra] = process.argv.slice(2);
  if (!Object.hasOwn(files, stage) || extra.length || !['--preview', '--publish'].includes(action)) {
    throw new Error('用法 node evals/intent-workshop.js --preview|--publish before|after');
  }
  if (action === '--publish') {
    if (existsSync('.env')) loadEnvFile('.env');
    console.log(await publishWorkshop(stage));
  } else {
    console.log(JSON.stringify(workshopExperiment(stage), null, 2));
  }
}
