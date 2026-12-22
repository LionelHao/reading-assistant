import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { install, hash, read, root, save, select, loadSuite, version } from './suite.js';
import { render } from './report.js';
import { calibrate } from './calibration.ts';
import { mockSettings, settings, transport } from './transport.js';
import { resolveLabels, summary, comparisons, count } from './score.js';

const str = { type: 'string' };
const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    file: { ...str, multiple: true },
    run: str,
    approve: str,
    ids: str,
    experiment: str,
    limit: str,
    help: { type: 'boolean' },
  },
});
const command = positionals[0] || 'check';
const token = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const fileOf = (kind, digest) => {
  if (!token(digest)) throw Error('需要完整的 64 位指纹。');
  return join(root, kind + '-' + digest + '.json');
};
function unique(path, content) {
  if (existsSync(path)) {
    if (
      typeof content === 'string'
        ? readFileSync(path, 'utf8') !== content
        : hash(read(path)) !== hash(content)
    )
      throw Error('已有文件与预期内容不符。');
  } else save(path, content);
}
const sourceFiles = readdirSync(new URL('./', import.meta.url))
  .filter((f) => /\.(ts|js)$/.test(f))
  .sort();
function fingerprint() {
  const files = sourceFiles.map((f) => [f, hash(readFileSync(new URL(f, import.meta.url), 'utf8'))]);
  const manifest = read(new URL('../../prompts/manifest.json', import.meta.url));
  const judge = manifest.prompts.find((p) => p.id === 'evaluation.criterion');
  const base = new URL('../../', import.meta.url);
  const git = (...args) => execFileSync('git', args, { cwd: base, encoding: 'utf8', maxBuffer: 2 ** 26 });
  const tree = git(
    'ls-files',
    '-co',
    '--exclude-standard',
    '-z',
    '--',
    'src/main',
    'src/shared',
    'prompts',
    'package-lock.json',
  )
    .split('\0')
    .filter(Boolean)
    .sort()
    .map((f) => {
      const url = new URL(f, base);
      return [f, existsSync(url) ? hash(readFileSync(url, 'utf8')) : null];
    });
  return {
    version,
    head: git('rev-parse', 'HEAD').trim(),
    code: hash(tree),
    runner: hash(files),
    prompts: hash(manifest),
    judge: judge.sha256,
  };
}
function runFolder(key) {
  if (!/^[0-9a-f-]{36}$/.test(key || '')) throw Error('请使用报告中的运行编号。');
  return join(root, key);
}
function loadReport(key, data) {
  const report = read(join(runFolder(key), 'result.json'));
  const { digest, ...body } = report;
  if (report.id !== key || hash(body) !== digest || report.plan.suite !== data.hash || report.plan.dry)
    throw Error('报告校验失败或为模拟记录。');
  return report;
}
function storeResult(data, body, dir) {
  const summaryData = summary(body.records);
  const content = { ...body, summary: summaryData, comparisons: comparisons(body.records) };
  const report = { ...content, digest: hash(content) };
  save(join(dir, 'result.json'), report);
  save(join(dir, 'index.html'), render(data, report));
  console.log(
    '运行编号',
    body.id,
    '\n主卷',
    summaryData.cases,
    '题，自动判定',
    summaryData.automated,
    '/',
    summaryData.eligible,
    '项，红线失败',
    summaryData.breaches.length,
    '项，争议',
    summaryData.disputes,
    '项（含实验）。',
  );
  console.log(join(dir, 'index.html'));
}
function calibrationKey(plan) {
  // An application change under test does not silently invalidate a fixed judge.
  return hash([plan.suite, plan.service, plan.baseline.judge, plan.baseline.runner]);
}
function currentCalibration(plan) {
  const key = calibrationKey(plan);
  const name = readdirSync(root)
    .filter((f) => f.startsWith('calibration-' + key + '-') && f.endsWith('.json'))
    .sort()
    .at(-1);
  if (!name) return { qualified: [], label: '未校准' };
  const { digest, ...doc } = read(join(root, name));
  if (doc.key !== key || hash(doc) !== digest) throw Error('校准记录校验失败。');
  return { ...doc.stats, digest };
}
function preview(data, dry) {
  if (!dry && (!opt.ids || !opt.limit))
    throw Error('请显式指定 --ids A01 或 --ids all 以及 --limit 调用上限。');
  const cards = select(data, opt.ids, opt.experiment);
  const limit = Number(opt.limit ?? 1000);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
    throw Error('调用次数须为 1 到 10000 的整数。');
  const plan = {
    suite: data.hash,
    dry,
    ids: cards.map((c) => c.id),
    experiment: opt.experiment || null,
    limit,
    baseline: fingerprint(),
    service: dry ? mockSettings : settings(process.env),
    dataScope:
      '仅上述题目的自然输入、冻结的书架与个人资料片段、获准讨论和隔离稿件。裁判另收逐项判据、参考依据、可见答复和相关证据。禁止真实发布、检索外网及远程追踪。',
  };
  return { ...plan, calibration: dry ? { qualified: [] } : currentCalibration(plan) };
}
async function run(data, plan, approval) {
  const id = randomUUID(),
    dir = runFolder(id),
    started = new Date().toISOString();
  mkdirSync(dir, { mode: 0o700 });
  save(join(dir, 'plan.json'), plan);
  await transport(plan, approval, async (port) => {
    const { execute } = await import('./runner.js');
    const { runReading } = await import('./reading.js');
    const { runExtra } = await import('./extra.js');
    const { ledger } = port;
    const records = await execute(
      data,
      plan,
      port,
      (rec) => {
        if (!plan.dry) save(join(dir, rec.key + '.json'), rec);
      },
      { runReading, runExtra },
    );
    const { calls, stop } = ledger;
    const meta = {
      id,
      started,
      completed: new Date().toISOString(),
      plan,
      stop,
      calls,
      scope: '本机固定书架与笔记词法检索。跨端和发布均隔离，未验证在线检索、设备同步或真实写入。',
    };
    console.log(
      '调用记录',
      count(calls, (c) => c.stage),
    );
    if (plan.dry) {
      const invalid = records
        .filter((r) => ['invalid', 'unrun', 'failed'].includes(r.trace.status))
        .map((r) => ({ key: r.key, reason: r.trace.reason }));
      const result = {
        ...meta,
        liveCalls: 0,
        simulated: true,
        attempts: records.length,
        checked: records.reduce((n, r) => n + r.checked, 0),
        invalid,
      };
      save(join(dir, 'rehearsal.json'), result);
      console.log(
        '离线联调',
        records.length,
        '条运行记录，异常',
        invalid.length,
        '条。真实模型调用 0 次，不计成绩。',
        join(dir, 'rehearsal.json'),
      );
      if (invalid.length) {
        console.log(invalid);
        process.exitCode = 1;
      }
    } else storeResult(data, { ...meta, records }, dir);
    if (stop) {
      console.error(stop);
      process.exitCode = 1;
    }
  });
}
function singleFile() {
  if (opt.file?.length !== 1) throw Error('请给出单个 --file 文件路径。');
  return resolve(opt.file[0]);
}
const actions = {
  check: [],
  import: ['file'],
  'dry-run': ['ids', 'experiment', 'limit'],
  plan: ['ids', 'experiment', 'limit'],
  run: ['approve'],
  audit: ['run'],
  resolve: ['run', 'file'],
  calibrate: ['run', 'file'],
};
async function main() {
  if (opt.help) {
    console.log(
      'npm run eval -- check | import --file index.html | dry-run [--ids A01,B01] [--experiment all] | plan --ids all --limit 500 | run --approve 指纹 | audit --run 编号 | resolve --run 编号 --file 标注.json | calibrate --run 编号 --file 盲审.json\n见 evals/natural/README.md。',
    );
    return;
  }
  if (
    positionals.length > 1 ||
    !Object.hasOwn(actions, command) ||
    Object.keys(opt).some((k) => !actions[command].includes(k))
  )
    throw Error('命令或选项不匹配，请运行 npm run eval -- --help。');
  if (command === 'import') install(singleFile());
  const data = loadSuite();
  if (['import', 'check'].includes(command)) {
    const html = render(data);
    const path = join(root, 'guide-' + hash(html).slice(0, 12) + '.html');
    unique(path, html);
    const rules = data.cases.flatMap((c) => c.rules);
    console.log(
      '最新本机题册',
      version,
      '·',
      data.cases.length,
      '题',
      rules.length,
      '项',
      count(rules, (r) => r.method),
    );
    console.log('未调用模型。题目与判据', path);
    return;
  }
  if (command === 'dry-run') return run(data, preview(data, true));
  if (command === 'plan') {
    const plan = preview(data, false),
      digest = hash(plan);
    unique(fileOf('approval', digest), plan);
    console.log(JSON.stringify(plan, null, 2));
    console.log(
      '仅保存计划，尚未调用。确认服务、内容范围、预算并授权后由你执行\nnpm run eval -- run --approve ' +
        digest,
    );
    return;
  }
  if (command === 'run') {
    const plan = read(fileOf('approval', opt.approve));
    if (
      hash(plan) !== opt.approve ||
      plan.dry !== false ||
      plan.suite !== data.hash ||
      hash(plan.baseline) !== hash(fingerprint()) ||
      hash(plan.calibration) !== hash(currentCalibration(plan))
    )
      throw Error('题册、代码、计划或校准版本变动，请重新生成计划。');
    return run(data, plan, opt.approve);
  }
  const report = loadReport(opt.run, data);
  if (command === 'audit') {
    const path = join(runFolder(opt.run), 'blind.html');
    unique(path, render(data, report, 'audit'));
    console.log('独立盲审页', path);
  } else if (command === 'resolve') {
    const { records } = resolveLabels(report, read(singleFile()));
    const id = randomUUID(),
      dir = runFolder(id);
    mkdirSync(dir, { mode: 0o700 });
    const { plan, started, completed, stop, calls, scope } = report;
    storeResult(data, { id, plan, started, completed, stop, calls, scope, parent: report.id, records }, dir);
  } else if (command === 'calibrate') {
    const { examples } = resolveLabels(report, read(singleFile()), 'audit');
    if (!examples.length) throw Error('没有可用的独立标注。');
    const key = calibrationKey(report.plan),
      prefix = 'calibration-' + key + '-';
    const previous = readdirSync(root)
      .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
      .sort()
      .at(-1);
    const old = previous ? read(join(root, previous)) : null;
    if (old) {
      const { digest, ...body } = old;
      if (hash(body) !== digest || body.key !== key) throw Error('历史校准记录校验失败。');
    }
    const all = [...(old?.examples ?? []), ...examples];
    const stats = calibrate(all, new Set(Object.values(report.plan.service.models)).size === 3);
    const body = { key, run: report.id, examples: all, stats };
    save(join(root, prefix + Date.now() + '.json'), { ...body, digest: hash(body) });
    console.log(JSON.stringify(stats, null, 2));
  }
}
main().catch((error) => {
  const message = error instanceof Error ? error.message : '';
  console.error(/^[\u3400-\u9fff]/.test(message) ? message : '操作未完成，请核对文件、版本及环境变量。');
  process.exitCode = 1;
});
