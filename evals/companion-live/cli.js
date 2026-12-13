import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { fingerprint } from '../companions/dataset.js';
import { model } from './capture.js';
import { manifest, digest, limit } from './batch.js';
import { prepare, replay } from './replay.js';
import { report } from './report.js';

async function main() {
  const {
    values: { approved, out },
  } = parseArgs({ options: { approved: { type: 'string' }, out: { type: 'string' } } });
  const live = approved !== undefined;
  if (live && (approved !== digest || out !== undefined)) throw Error('授权标识或路径不正确');
  const mode = live ? 'live' : 'dry';
  const { requests, excluded } = manifest();
  const env = live && process.env.DEEPSEEK_API_KEY ? { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY } : {};
  const ctx = await prepare();
  const dir = 'evals/companion-live';
  ctx.meta.evaluator = fingerprint(
    readdirSync(dir)
      .filter((f) => f.endsWith('.js'))
      .sort()
      .map((f) => [f, readFileSync(join(dir, f), 'utf8')]),
  );
  const usage = { input: 0, output: 0, unknown: 0, cost: 0 };
  const data = {
    mode,
    digest,
    model,
    meta: ctx.meta,
    started: new Date().toISOString(),
    limit,
    planned: requests.length,
    calls: 0,
    usage,
    stop: null,
    excluded,
    records: [],
    rows: [],
  };
  const folder = live
    ? 'docs/validation/companion-regression/live'
    : (out ?? '.companion-reports/rehearsal-' + Date.now());
  mkdirSync('.companion-reports', { recursive: true });
  // Creating the live directory exclusively prevents re-sending this batch,
  // including after an interrupted process. No automatic resume or retries.
  mkdirSync(folder, { mode: 0o700 });
  const journal = join(folder, 'progress.jsonl');
  const worker = new Worker(new URL('./model-worker.js', import.meta.url), {
    workerData: { mode, approval: approved },
    env,
    execArgv: [],
  });
  try {
    for (const [index, request] of requests.entries()) {
      let result;
      if (!data.stop) {
        const sample = live ? undefined : ctx.lookup.get(ctx.key(request.refs[0])).sample;
        const waiting = once(worker, 'message');
        worker.postMessage({ index, sample });
        [result] = await waiting;
        const { calls, ms, reason, usage: tokens, stop, http } = result;
        data.records.push({ sha: request.sha, ms, reason, usage: live ? tokens : undefined, stop, http });
        if (live) {
          data.calls += calls;
          if (tokens) {
            usage.input += tokens.input;
            usage.output += tokens.output;
            usage.cost = (usage.input * 2 + usage.output * 8) / 1e6;
          } else usage.unknown += calls;
        }
        if (stop) data.stop = stop;
      }
      const rows = [];
      for (const ref of request.refs) {
        try {
          rows.push(await replay(ctx, request, ref, result));
        } catch {
          data.stop = '重放校验失败';
          rows.push(await replay(ctx, request, ref, { stop: data.stop }));
        }
      }
      data.rows.push(...rows);
      if (result) {
        if (live)
          appendFileSync(journal, JSON.stringify({ record: data.records.at(-1), rows }) + '\n', {
            mode: 0o600,
          });
        if (!index || (index + 1) % 10 === 0 || data.stop)
          console.log(mode, index + 1, '/', requests.length, '累计预估', usage.cost, data.stop ?? '');
      }
    }
  } finally {
    await worker.terminate();
  }
  data.ended = new Date().toISOString();
  writeFileSync(join(folder, 'result.json'), JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
  writeFileSync(join(folder, 'index.html'), report(data), { flag: 'wx', mode: 0o600 });
  const failures = data.rows.filter((r) => r.checks.some((c) => c.status === 'fail'));
  console.log(
    folder,
    data.records.length,
    '次',
    data.rows.length,
    '条动作',
    failures.length,
    '条存在差异',
    data.stop ?? '完成',
  );
  if (data.stop || (!live && failures.length)) process.exitCode = 1;
}

main().catch(() => {
  console.error('评测中止，请检查清单、模型配置、授权参数及输出路径。禁止自动重发。');
  process.exitCode = 1;
});
