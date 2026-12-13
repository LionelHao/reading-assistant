import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync, existsSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { fingerprint } from '../companions/dataset.js';
import { endpoint } from '../companion-live/capture.js';
import { validateBatch } from './scope.js';

const { batch, approval } = workerData;
validateBatch(batch);
if (!parentPort || fingerprint(batch) !== approval) throw Error('输入清单不匹配');
const key =
  process.env.DEEPSEEK_API_KEY ||
  (existsSync('.env') && parseEnv(readFileSync('.env', 'utf8')).DEEPSEEK_API_KEY);
if (!key) throw Error('未配置模型');
let next = 0,
  stopped = false;
parentPort.on('message', async (message) => {
  const entry = batch.requests[next];
  if (stopped || !entry || message !== fingerprint(entry)) {
    stopped = true;
    parentPort.postMessage({ status: 0 });
    return;
  }
  next++;
  try {
    // Authorization is confined to this worker. Only the frozen LangChain
    // wire request is forwarded, with a hard output ceiling.
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(60000),
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(entry.body),
    });
    if (
      !response.ok ||
      !response.body ||
      !response.headers.get('content-type')?.includes('text/event-stream')
    ) {
      stopped = true;
      parentPort.postMessage({ status: response.status });
      await response.body?.cancel();
      return;
    }
    parentPort.postMessage({ status: response.status, stream: response.body }, [response.body]);
  } catch {
    if (!stopped) parentPort.postMessage({ status: 0 });
    stopped = true;
  }
});
