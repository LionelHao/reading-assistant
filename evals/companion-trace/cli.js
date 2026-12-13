import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { loadDeck, fingerprint } from '../companions/dataset.js';
import { model } from '../companion-live/capture.js';
import { pilot } from './scope.js';
import { recorder } from './record.js';
import { Gate, openWorker } from './gate.js';
import { render } from './view.js';

async function main() {
  const {
    values: { out, cases, live },
  } = parseArgs({
    options: { out: { type: 'string' }, cases: { type: 'string' }, live: { type: 'boolean' } },
  });
  const deck = loadDeck();
  const ids = cases ? cases.split(',') : live ? pilot : deck.map((c) => c.id);
  const cards = ids.map((id) => deck.find((c) => c.id === id));
  if (cards.some((c) => !c) || ids.length !== new Set(ids).size) throw Error('未知或重复题号');
  const dir = resolve(out ?? join('.companion-reports', 'native-' + Date.now()));
  mkdirSync('.companion-reports', { recursive: true });
  mkdirSync(dir, { mode: 0o700 });
  const env = live && process.env.DEEPSEEK_API_KEY ? { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY } : {};
  let rl;
  async function authorize(path, sha, batch) {
    console.log(
      '清单',
      path,
      'SHA-256',
      sha,
      '本批请求',
      batch.requests.length,
      '整轮上限',
      batch.scope.count,
      '次',
      batch.scope.limit,
      '元',
    );
    rl ??= createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    return rl.question('经负责人确认此清单后输入其 SHA-256，其他输入终止。\n');
  }
  const gate = live ? new Gate(ids, dir, authorize, (batch, sha) => openWorker(batch, sha, env)) : null;
  const run = await recorder(gate);
  const { metadata } = await import('../companions/experiment.js');
  const { dataset, source, prompts, runner, profiles, lock, sha } = metadata();
  const base = 'evals/companion-trace';
  const version = fingerprint(
    readdirSync(base)
      .filter((f) => f.endsWith('.js'))
      .sort()
      .map((f) => [f, readFileSync(join(base, f), 'utf8')]),
  );
  const meta = {
    dataset,
    source,
    prompts,
    runner: fingerprint([runner, version]),
    profiles,
    lock,
    sha,
    model: live ? model : 'fixture',
  };
  const rows = [];
  try {
    if (gate) {
      const jobs = cards.map((c) => run(c).finally(() => gate.finish()));
      await gate.run();
      rows.push(...(await Promise.all(jobs)));
    } else {
      for (const card of cards) rows.push(await run(card));
    }
  } finally {
    rl?.close();
  }
  const data = {
    version: '035',
    mode: live ? 'live' : 'dry',
    meta,
    rows,
    stats: gate?.stats ?? { calls: 0 },
  };
  for (const [file, contents] of [
    ['result.json', JSON.stringify(data, null, 2)],
    ['index.html', render(data)],
  ])
    writeFileSync(join(dir, file), contents, { flag: 'wx', mode: 0o600 });
  const failed = rows.filter((r) => r.root.outputs.failed).map((r) => r.id);
  console.log(dir, rows.length, '题，差异', failed, JSON.stringify(data.stats));
  if (gate?.stats.stop || (!live && failed.length)) process.exitCode = 1;
}
main().catch(() => {
  console.error('原生评测中止，请核对题号、输入授权与独占目录。不会自动重发。');
  process.exitCode = 1;
});
