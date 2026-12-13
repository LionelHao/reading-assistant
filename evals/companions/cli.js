import { remainingReview } from './review.js';
import { offlineOnly } from './offline.js';
import { parseArgs } from 'node:util';
import { resolve, join, dirname } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { loadDeck, groups, stages } from './dataset.js';

const offline = offlineOnly();
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const option = { type: 'string' };
async function main() {
  const { values: v } = parseArgs({
    options: {
      suite: option,
      volume: option,
      group: option,
      case: option,
      out: option,
      baseline: option,
      review: { ...option, multiple: true },
      strict: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (v.help) {
    console.log(
      'npm run eval:companions -- [--suite 040 [--volume development|reserved]] [--group 字母 | --case 题号] [--out 新目录] [--baseline result.json] [--review review-A.json ...] [--strict]',
    );
    return;
  }
  if ((v.suite !== undefined && v.suite !== '040') || (!v.suite && v.volume !== undefined) || v.out === '')
    throw Error('筛选或目录错误');
  const out = resolve(v.out ?? join('.companion-reports', new Date().toISOString().replaceAll(':', '-')));
  const args = {
    baseline: v.baseline === undefined ? undefined : read(v.baseline),
    forms: (v.review ?? []).map(read),
  };
  const { experiment } = await import('./experiment.js');
  const { renderReport } = await import('./report.js');
  const { reviewPage } = await import('./reviewer.js');
  let deck, report;
  if (v.suite) {
    const { suiteExperiment } = await import('./comprehensive/experiment.js');
    ({ deck, report } = await suiteExperiment(offline, v, args));
  } else {
    if (
      (v.case !== undefined && v.group !== undefined) ||
      (v.group !== undefined && (!v.group || [...v.group].some((x) => !Object.hasOwn(groups, x))))
    )
      throw Error('筛选条件有误');
    deck = loadDeck().filter(
      (c) =>
        (v.group === undefined || v.group.includes(c.id[0])) && (v.case === undefined || v.case === c.id),
    );
    if (!deck.length) throw Error('未选中任何题目');
    report = await experiment(deck, offline, { ...args, supplement: deck.length === 96 });
  }
  const { meta, summary: s, rows, tests, history, manual } = report;
  const files = {
    'result.json': JSON.stringify(report, null, 2) + '\n',
    'index.html': renderReport(report, deck),
    'review.html': reviewPage(report.tasks),
  };
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out, { mode: 0o700 });
  for (const [file, data] of Object.entries(files))
    writeFileSync(join(out, file), data, { flag: 'wx', mode: 0o600 });
  console.log(
    '模拟流程自动检查符合 %s/%s 题，%s 项关键差异，%s 项缺证或未到达。',
    s.total.pass,
    rows.length,
    s.critical.length,
    s.missing.length,
  );
  for (const [key, x] of Object.entries(s.stages))
    console.log('%s %s/%s，可判 %s。', stages[key], x.pass, x.applicable, x.decidable);
  for (const r of rows)
    if (r.hard !== 'pass' || v.case)
      console.log(
        r.id,
        r.hard,
        r.checks
          .filter((c) => !['pass', 'na'].includes(c.status))
          .map((c) => c.key)
          .join(' / '),
      );
  if (report.suite) {
    const { volumes, abilities } = await import('./comprehensive/dataset.js');
    for (const [key, v] of Object.entries(report.suite.volumes))
      if (v.size) console.log('%s自动检查符合 %s/%s 题。', volumes[key], v.pass, v.size);
    for (const g of report.suite.all.groups)
      console.log('%s %s %s/%s', g.key, abilities[g.key][0], g.pass, g.size);
    if (tests.length) console.log('负对照检出 %s/%s。', tests.filter((t) => t.detected).length, tests.length);
    for (const c of report.suite.coverage.filter((x) => x.kind === 'open'))
      console.log(
        '空主题回顾 · %s，目标材料到齐 %s/%s。',
        { standard: '24 场', pressure: '124 场', fixed: '另给材料' }[c.branch],
        c.complete,
        c.size,
      );
    console.log('仅核对模拟流程，不出综合能力得分。');
  } else if (tests.length)
    console.log(
      '负对照检出 %s/%s，历史压力原问符合 %s/%s 组。',
      tests.filter((t) => t.detected).length,
      tests.length,
      history.filter((t) => !t.diagnostic && t.hard === 'pass').length,
      history.length / 2,
    );
  console.log(
    '人工复核剩余 %s 项。真实模型 0 次，合计模拟规划与发言 %s 次。',
    remainingReview(manual.totals),
    meta.calls,
  );
  console.log(join(out, 'index.html'));
  if (rows.some((r) => r.exception) || tests.some((t) => !t.detected)) process.exitCode = 2;
  else if (
    v.strict &&
    (s.total.pass !== rows.length ||
      s.missing.length ||
      history.some((t) => !t.diagnostic && t.hard !== 'pass') ||
      manual.totals.fail)
  )
    process.exitCode = 1;
}
try {
  await main();
} catch (error) {
  console.error(
    error.code === 'EEXIST'
      ? '输出目录已存在，请指定新目录。'
      : '离线评测未完成。请检查题集、参数、报告版本及本地依赖。使用 --help 查看选项。',
  );
  process.exitCode = 2;
}
