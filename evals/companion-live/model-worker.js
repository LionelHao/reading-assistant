import { parentPort, workerData } from 'node:worker_threads';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { digest, generate, manifest, mockStream, reserve, limit } from './batch.js';
import { model, endpoint } from './capture.js';

const { requests } = manifest();
const live = workerData.mode === 'live';
if (!parentPort || (live ? workerData.approval !== digest : workerData.mode !== 'dry'))
  throw Error('缺少运行范围');
const key = live
  ? process.env.DEEPSEEK_API_KEY ||
    (existsSync('.env') && parseEnv(readFileSync('.env', 'utf8')).DEEPSEEK_API_KEY)
  : 'mock';
if (!key) throw Error('模型未配置');
for (const name of Object.keys(process.env)) delete process.env[name];
process.env.DEEPSEEK_API_KEY = key;
process.env.DEEPSEEK_BASE_URL = new URL(endpoint).origin;
process.env.DEEPSEEK_MODEL = model;
const network = globalThis.fetch;
globalThis.fetch = async () => {
  throw Error('禁止其他外联');
};
const { streamModel } = await import('../../src/main/llm.ts');
let next = 0,
  busy = false,
  stopped = false;
parentPort.on('message', async ({ index, sample }) => {
  if (
    stopped ||
    busy ||
    index !== next ||
    !requests[next] ||
    (next + 1) * reserve > limit * 1e6 ||
    (live && sample !== undefined)
  ) {
    stopped = true;
    parentPort.postMessage({ stop: '批次边界拦截', calls: 0 });
    return;
  }
  const { body } = requests[next++];
  busy = true;
  const result = await generate(streamModel, live ? network : async () => mockStream(sample), body);
  stopped = Boolean(result.stop);
  busy = false;
  parentPort.postMessage(result);
});
