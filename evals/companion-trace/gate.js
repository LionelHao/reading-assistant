import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { scope, validateBatch } from './scope.js';
import { fingerprint } from '../companions/dataset.js';
import { maxInput, maxOutput } from '../companion-live/capture.js';

export async function openWorker(batch, approval, env) {
  const worker = new Worker(new URL('./network.js', import.meta.url), {
    env,
    workerData: { batch, approval },
    execArgv: [],
  });
  let failure;
  worker.on('error', () => {
    failure = true;
  });
  return {
    async send(entry, signal) {
      if (failure) throw Error('接收端不可用');
      const pending = once(worker, 'message', { signal });
      worker.postMessage(fingerprint(entry));
      const [{ status, stream }] = await pending;
      if (status !== 200 || !stream) throw Error('模型服务中断');
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    },
    close: () => worker.terminate(),
  };
}

// Active graphs wait before starting the adapter. A wave consists of precisely
// one next input per waiting graph. Execute those requests serially and keep
// each subsequent input behind a fresh approval.
export class Gate {
  constructor(ids, dir, approve, connect) {
    this.scope = scope(ids);
    this.dir = dir;
    this.approve = approve;
    this.connect = connect;
    this.active = ids.length;
    this.queue = [];
    this.wave = 0;
    this.stats = { calls: 0, input: 0, output: 0, unknown: 0, cost: 0, stop: null };
  }
  request(ref, body) {
    if (this.stats.stop) return;
    const waiter = Promise.withResolvers();
    this.queue.push({ entry: { ref, body }, waiter, done: Promise.withResolvers() });
    this.wake?.();
    return waiter.promise;
  }
  finish() {
    this.active--;
    this.wake?.();
  }
  async send(grant, body, signal) {
    if (
      !grant ||
      grant !== this.current ||
      grant.sent ||
      fingerprint(body) !== fingerprint(grant.entry.body) ||
      this.stats.calls >= this.scope.count ||
      this.stats.stop
    )
      throw Error('发送未获批准');
    grant.sent = true;
    this.stats.calls++;
    return this.worker.send(grant.entry, signal);
  }
  complete(grant, { usage, stopReason }) {
    if (!grant || grant !== this.current) return;
    if (
      !grant.sent ||
      !usage ||
      !Number.isSafeInteger(usage.input) ||
      !Number.isSafeInteger(usage.output) ||
      usage.input < 1 ||
      usage.output < 0
    ) {
      this.stats.stop = '用量缺失';
      if (grant.sent) this.stats.unknown++;
    } else {
      this.stats.input += usage.input;
      this.stats.output += usage.output;
      this.stats.cost = (this.stats.input * 2 + this.stats.output * 8) / 1e6;
      if (usage.input > maxInput || usage.output > maxOutput || stopReason !== 'stop')
        this.stats.stop = '达到限制或未正常结束';
    }
    grant.done.resolve();
  }
  failed(grant) {
    if (!grant || grant !== this.current) return;
    if (grant.sent) this.stats.unknown++;
    this.stats.stop = '传输或模型失败';
    grant.done.resolve();
  }
  async run() {
    while (this.active) {
      if (this.queue.length < this.active) {
        await new Promise((resolve) => {
          this.wake = resolve;
        });
        continue;
      }
      const group = this.queue
        .splice(0)
        .sort((a, b) => this.scope.ids.indexOf(a.entry.ref.id) - this.scope.ids.indexOf(b.entry.ref.id));
      const batch = { scope: this.scope, priorCalls: this.stats.calls, requests: group.map((q) => q.entry) };
      try {
        validateBatch(batch);
        const sha = fingerprint(batch);
        const file = join(this.dir, 'requests-' + ++this.wave + '.json');
        writeFileSync(file, JSON.stringify(batch, null, 2), { flag: 'wx', mode: 0o600 });
        if ((await this.approve(file, sha, batch)) !== sha) {
          this.stats.stop = '未获授权';
        } else {
          this.worker = await this.connect(batch, sha);
          for (const grant of group) {
            if (this.stats.stop) break;
            this.current = grant;
            grant.waiter.resolve(grant);
            await grant.done.promise;
            this.current = null;
          }
        }
      } catch {
        this.stats.stop = '授权或输入边界校验失败';
      } finally {
        if (this.worker) await this.worker.close();
        this.worker = null;
        for (const g of group) g.waiter.resolve(null);
      }
      if (this.stats.stop) {
        for (const g of this.queue.splice(0)) g.waiter.resolve(null);
        return;
      }
    }
  }
}
