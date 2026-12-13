import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint } from '../companions/dataset.js';
import { assertSafe, project } from './project.js';
import { submit, bindChildren, importWindow } from './transport.js';
import { verifyExperiment, verifyChildren } from './verify.js';

export const batchId = '20ba6b1ba70aade74f93bd4d82576d4d44cbcf73502866ffe43c02fb158dcd9c';
const previewPath = new URL(
  '../../docs/validation/companion-regression/langsmith-preview.html',
  import.meta.url,
);
export function confirmed(approval, mode, secrets) {
  if (approval !== batchId || mode !== 'full') throw Error('缺少确认');
  const { payload, digest } = project();
  const rendered = JSON.parse(
    readFileSync(previewPath, 'utf8').match(
      /<script id="manifest" type="application\/json">(.+?)<\/script>/su,
    )[1],
  );
  if (digest !== batchId || fingerprint(rendered) !== batchId) throw Error('预览不匹配');
  assertSafe(payload, secrets);
  return payload;
}

const save = (path, value) =>
  writeFileSync(path, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
const load = (path) => JSON.parse(readFileSync(path, 'utf8'));

// A pending marker is written before any POST. Lost responses are ambiguous.
// Preserve the marker; never post the same experiment or child batch twice.
async function once(dir, label, body, write) {
  const file = join(dir, label + '.json');
  const hash = fingerprint(body);
  if (existsSync(file)) {
    const prior = load(file);
    if (prior.hash !== hash) throw Error('回执不匹配');
    return prior.receipt;
  }
  if (!write) throw Error('缺少已保存回执');
  save(file + '.pending', { hash });
  const receipt = await write();
  save(file, { hash, receipt });
  return receipt;
}

export async function publish({ approval, mode, key, secrets = [], dir, send, operation }) {
  if (!key || !['results', 'traces', 'verify'].includes(operation) || typeof send !== 'function')
    throw Error('无效入口');
  const { experiments } = confirmed(approval, mode, [...secrets, key]);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const reports = [];
  let dataset;
  for (const i of [2, 0, 1]) {
    const entry = experiments[i];
    const body = importWindow(entry.body);
    const label = 'snapshot-' + i;
    const receipt = await once(
      dir,
      label,
      body,
      operation === 'results' ? () => submit('experiment', body, key, send) : null,
    );
    if (
      (dataset && receipt.datasetId !== dataset) ||
      receipt.experimentName !== body.experiment_name ||
      receipt.datasetName !== body.dataset_name
    )
      throw Error('实验未正确配对');
    dataset = receipt.datasetId;
    console.log(body.experiment_name, '已收到实验回执');
    if (operation === 'results') continue;
    const { roots, datasetUrl, experimentUrl, feedbackKeys } = await verifyExperiment(
      receipt,
      body,
      key,
      send,
    );
    const nodes = bindChildren(entry, roots, receipt);
    if (operation === 'traces') {
      for (let offset = 0; offset < nodes.length; offset += 50) {
        const batch = { post: nodes.slice(offset, offset + 50), patch: [] };
        await once(dir, label + '-nodes-' + offset, batch, async () => {
          await submit('children', batch, key, send);
          return { count: batch.post.length };
        });
      }
      console.log('根节点已核查', roots.length, '提交子节点', nodes.length);
    } else {
      const ids = nodes.map((n) => n.id);
      const found = await verifyChildren(receipt, ids, key, send, new Map(nodes.map((n) => [n.id, n])));
      if (found.length !== ids.length) throw Error('子节点尚未全部核实');
      console.log('已核查', roots.length, '行', found.length, '个子节点');
      reports.push({
        ...receipt,
        datasetUrl,
        experimentUrl,
        feedbackKeys,
        rows: roots.length,
        children: found.length,
      });
    }
  }
  return experiments
    .map((e) => reports.find((r) => r.experimentName === e.body.experiment_name))
    .filter(Boolean);
}
