import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { offlineOnly } from '../companions/offline.js';
import { reportPage, reviewPage, approvalPreview, compareRows, blindForms } from './report.js';

const offline = offlineOnly();
const option = { type: 'string' };
async function main() {
  const { values: v } = parseArgs({
    options: {
      case: option,
      group: option,
      out: option,
      baseline: option,
      strict: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (v.help)
    return console.log(
      'npm run eval:companions:delivery -- [--case C01 | --group ABC] [--strict] [--out 新目录] [--baseline result.json]',
    );
  const { cards, datasetHash, groups } = await import('./cases.js');
  const { execute } = await import('./run.js');
  const { controls } = await import('./controls.js');
  const { rules, stages, runnerHash } = await import('./score.js');
  const { metadata } = await import('../companions/experiment.js');
  if (
    (v.case !== undefined && v.group !== undefined) ||
    (v.group !== undefined && (!v.group || [...v.group].some((x) => !Object.hasOwn(groups, x)))) ||
    v.out === ''
  )
    throw Error('筛选条件或目录无效。');
  const chosen = cards.filter(
    (c) => (v.case === undefined || v.case === c.id) && (!v.group || v.group.includes(c.group)),
  );
  if (!chosen.length) throw Error('没有匹配的题目。');
  const meta = { ...metadata(), dataset: datasetHash, rules, deliveryRunner: runnerHash };
  const rows = [];
  for (const c of chosen) rows.push(await execute(c, offline));
  const negatives = await controls(offline);
  const result = { meta: { ...meta, blocked: offline.blocked }, rows, negatives };
  const baseline = v.baseline === undefined ? undefined : JSON.parse(readFileSync(v.baseline, 'utf8'));
  const diff = v.baseline === undefined ? undefined : compareRows(result, baseline);
  const preview = approvalPreview(result, baseline);
  const forms = blindForms(result, baseline, chosen);
  const files = {
    'result.json': JSON.stringify({ ...result, diff }, null, 2) + '\n',
    'index.html': reportPage(result, chosen, groups, stages, diff),
    'review.html': reviewPage(forms),
    'review-key.json': JSON.stringify(
      forms.map(({ id, key }) => ({ id, key })),
      null,
      2,
    ),
  };
  if (preview)
    Object.assign(files, {
      'preview.json': JSON.stringify(preview, null, 2) + '\n',
      'preview.html': reportPage(preview),
    });
  const out = resolve(v.out ?? join('.companion-reports', 'delivery-' + Date.now()));
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out, { mode: 0o700 });
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(out, name), content, { flag: 'wx', mode: 0o600 });
  const failed = rows.filter((r) => r.hard !== 'pass');
  const missed = negatives.filter((c) => !c.detected);
  console.log(
    '离线专项符合 %d/%d，负对照检出 %d/%d，真实调用 0 次。',
    rows.length - failed.length,
    rows.length,
    negatives.length - missed.length,
    negatives.length,
  );
  for (const row of failed)
    console.log(
      row.id,
      row.hard,
      row.checks
        .filter((x) => !['pass', 'na'].includes(x.status))
        .map((c) => c.key)
        .join(' / '),
    );
  console.log(join(out, 'index.html'));
  if (offline.blocked || rows.some((r) => r.exception) || missed.length || !negatives.length)
    process.exitCode = 2;
  else if (v.strict && failed.length) process.exitCode = 1;
}
main().catch((error) => {
  console.error(error.code === 'EEXIST' ? '输出目录已存在，请使用新目录。' : error.message);
  process.exitCode = 2;
});
