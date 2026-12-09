import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateRag } from '../evals/rag.js';

test('第 11 课在内存库核对真实项目原文、引用和无命中问题，全程离线', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('禁止联网');
  });
  const report = await evaluateRag();
  assert.equal(report.total, 5);
  assert.equal(report.hits, report.total, JSON.stringify(report.results));
  assert.equal(report.empty, true);
  assert.equal(report.passed, true, JSON.stringify(report.results));
  assert.equal(network.mock.callCount(), 0);
});
