import { workerData } from 'node:worker_threads';
import assert from 'node:assert/strict';
import { mockStream } from '../../evals/companion-live/batch.js';

// Exercise the real transport worker with an isolated, in-memory SSE server.
if (!workerData || process.env.DEEPSEEK_API_KEY !== 'mock-035') throw Error('test worker only');
globalThis.fetch = async (url, init) => {
  assert.equal(url, 'https://api.deepseek.com/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.headers.Authorization, 'Bearer mock-035');
  assert.deepEqual(JSON.parse(init.body), workerData.batch.requests[0].body);
  assert.doesNotMatch(init.body, /mock-035/);
  return mockStream('原文');
};
await import('../../evals/companion-trace/network.js');
