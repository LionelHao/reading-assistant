import assert from 'node:assert/strict';
import test from 'node:test';
import { localEmbeddings } from '../src/main/ai/rag/embeddings.ts';
import { Embeddings } from '@langchain/core/embeddings';

const model = 'bge-m3:latest';
const digest = 'a'.repeat(64);
const tags = () => Response.json({ models: [{ name: model, digest }] });
const vector = (x, y = 0) => [x, y, ...Array(1022).fill(0)];

test('BGE-M3 只请求回环地址，按顺序分批，查询和文档共用归一化逻辑', async (t) => {
  const requests = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    if (requests.length === 1) return tags();
    const { input } = JSON.parse(options.body);
    return Response.json({ model, embeddings: input.map((text) => vector(Number(text), 4)) });
  });
  const embeddings = await localEmbeddings();
  assert.ok(embeddings instanceof Embeddings);
  assert.equal(embeddings.fingerprint, `${model}@${digest}`);
  assert.deepEqual(await embeddings.embedDocuments([]), []);
  assert.equal(fetch.mock.callCount(), 1);
  const input = Array.from({ length: 25 }, (_, i) => String(i));
  const results = await embeddings.embedDocuments(input);
  assert.equal(results.length, input.length);
  for (const [i, result] of results.entries()) {
    assert.equal(result.length, 1024);
    assert.ok(Math.abs(Math.hypot(...result) - 1) < 1e-12);
    assert.equal(result[0], i / Math.hypot(i, 4));
  }
  assert.deepEqual(await embeddings.embedQuery('3'), vector(0.6, 0.8));
  assert.equal(requests.length, 4);
  assert.equal(requests[0].url, 'http://127.0.0.1:11434/api/tags');
  assert.equal(requests[0].method, 'GET');
  for (const request of requests) {
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
  }
  const batches = [input.slice(0, 24), input.slice(24), ['3']];
  for (const [index, request] of requests.slice(1).entries()) {
    assert.equal(request.url, 'http://127.0.0.1:11434/api/embed');
    assert.equal(request.method, 'POST');
    assert.deepEqual(JSON.parse(request.body), { model, input: batches[index], truncate: false });
  }
});

test('服务故障不泄露响应、不重试，缺模型或版本时拒绝建库', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('内部地址和请求内容');
  });
  await assert.rejects(localEmbeddings(), {
    message: '本机 Ollama 服务不可用，请检查服务或使用 --keyword。',
  });
  assert.equal(fetch.mock.callCount(), 1);
  for (const entry of [
    { name: 'other', digest },
    { name: model, digest: 'invalid' },
  ]) {
    fetch.mock.mockImplementation(async () => Response.json({ models: [entry] }));
    await assert.rejects(localEmbeddings(), /未找到有效的 bge-m3/);
  }
  fetch.mock.mockImplementation(async () => tags());
  const embeddings = await localEmbeddings();
  fetch.mock.mockImplementation(async () => new Response('内部请求内容', { status: 503 }));
  await assert.rejects(embeddings.embedQuery('问题'), /本机 Ollama 服务不可用/);
  assert.equal(fetch.mock.callCount(), 5);
});

test('拒绝模型不符、批次缺失、维度异常、含非数值或全零的向量', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => tags());
  const embeddings = await localEmbeddings();
  for (const data of [
    { model: 'other', embeddings: [vector(1)] },
    { model, embeddings: [] },
    { model, embeddings: [[1]] },
    { model, embeddings: [vector('1')] },
    { model, embeddings: [vector(0)] },
  ]) {
    fetch.mock.mockImplementation(async () => Response.json(data));
    await assert.rejects(embeddings.embedQuery('问题'), /本机模型/);
  }
});

test('取消时中止批次，不发起下一批，也不把取消包装成服务错误', async (t) => {
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, 'fetch', async () => tags());
  const embeddings = await localEmbeddings(controller.signal);
  fetch.mock.mockImplementation(async (_url, { signal }) => {
    controller.abort();
    signal.throwIfAborted();
  });
  await assert.rejects(embeddings.embedDocuments(Array(25).fill('段落')), { name: 'AbortError' });
  await assert.rejects(localEmbeddings(controller.signal), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 2);
});
