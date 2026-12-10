import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { toDocuments } from '../src/main/ai/rag/documents.ts';
import { MultiQueryRetriever, ProjectRetriever } from '../src/main/ai/rag/retriever.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { buildIndex } from '../src/main/ai/rag/store.ts';

const signal = new AbortController().signal;
function documents(texts) {
  return splitDocuments(
    texts.flatMap((text, i) => toDocuments({ kind: 'txt', title: '文档', source: 'doc-' + i, text })),
  );
}

test('第 14 课 · 多问先去重再串行召回，保留原问标识符和首个 Document，单路重复不会多投票', async (t) => {
  const [a, b, c] = documents(['甲', '乙', '丙']);
  const retrieve = t.mock.fn(async (query) => (query === 'PDF Limit' ? [a, a, b] : [c, { ...b }]));
  const hits = await new MultiQueryRetriever(retrieve, [' ＰＤＦ  limit ', '文档上限'], signal).invoke(
    'PDF Limit',
    { signal },
  );
  assert.deepEqual(
    retrieve.mock.calls.map((c) => c.arguments[0]),
    ['PDF Limit', '文档上限'],
  );
  assert.deepEqual(hits, [b, a, c]);
  assert.equal(hits[0], b);
});

test('第 14 课 · 每路与合并后分别限制在 30 条，候选为空则返回空列表', async () => {
  const docs = documents(Array.from({ length: 33 }, (_, i) => String(i)));
  const retrieve = async (query) => (query === '原问' ? docs : [docs[31], docs[30]]);
  const hits = await new MultiQueryRetriever(retrieve, ['改写'], signal).invoke('原问');
  assert.equal(hits.length, 30);
  assert.deepEqual(hits.slice(0, 4), [docs[0], docs[31], docs[1], docs[30]]);
  assert.deepEqual(await new MultiQueryRetriever(async () => [], [], signal).invoke('原问'), []);
});

test('第 14 课 · 非法输入先拦截，检索失败、无效 ID 或取消时不返回部分结果', async (t) => {
  const retrieve = t.mock.fn(async () => []);
  for (const variants of [['有效', ' '], ['甲', '乙', '丙'], ['x'.repeat(1001)]])
    await assert.rejects(new MultiQueryRetriever(retrieve, variants, signal).invoke('原问'), /多问检索/);
  await assert.rejects(new MultiQueryRetriever(retrieve, [], signal).invoke(' '), /多问检索/);
  await assert.rejects(new MultiQueryRetriever(retrieve, [], AbortSignal.abort()).invoke('原问'), {
    name: 'AbortError',
  });
  assert.equal(retrieve.mock.callCount(), 0);
  await assert.rejects(
    new MultiQueryRetriever(async () => [{ id: ' ' }], [], signal).invoke('原问'),
    /片段 ID/,
  );
  const abort = new AbortController();
  const cancelled = t.mock.fn(async () => {
    abort.abort();
    return [];
  });
  await assert.rejects(new MultiQueryRetriever(cancelled, ['甲'], abort.signal).invoke('原问'), {
    name: 'AbortError',
  });
  assert.equal(cancelled.mock.callCount(), 1);
  const fail = t.mock.fn(async (query) => {
    if (query === '甲') throw new Error('停止检索');
    return documents(['结果']);
  });
  await assert.rejects(new MultiQueryRetriever(fail, ['甲', '乙'], signal).invoke('原问'), /停止检索/);
  assert.equal(fail.mock.callCount(), 2);
});

test('第 14 课 · HyDE 只改向量输入，关键词仍用原问，各路只返回授权原文', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const chunks = documents(['书架', '假设内容', '跨端资料']);
  const axis = (n) => Array.from({ length: 1024 }, (_, i) => Number(n === i));
  const model = {
    fingerprint: 'test',
    embedDocuments: async () => chunks.map((_, i) => axis(i)),
    embedQuery: t.mock.fn(async () => axis(2)),
  };
  await buildIndex(db, chunks, model);
  const make = (options = {}) =>
    new ProjectRetriever(db, chunks, {
      candidates: true,
      embeddings: async () => model,
      denseText: '假设内容',
      ...options,
    });
  assert.deepEqual(await make().invoke('书架'), [chunks[0], chunks[2]]);
  assert.deepEqual(model.embedQuery.mock.calls[0].arguments, ['假设内容']);
  assert.deepEqual(await make({ source: 'doc-0' }).invoke('书架'), [chunks[0]]);
  const scoped = make({ source: 'doc-0', denseText: undefined });
  const multi = new MultiQueryRetriever((q) => scoped.invoke(q), ['假设内容', '跨端资料'], signal);
  assert.deepEqual(await multi.invoke('书架'), [chunks[0]]);
  for (const denseText of [' ', 'x'.repeat(1001)])
    await assert.rejects(make({ denseText }).invoke('书架'), /HyDE/);
  await assert.rejects(make({ candidates: false, mode: 'keyword' }).invoke('书架'), /HyDE/);
  await assert.rejects(
    make({ candidates: false, embeddings: async () => ({ ...model, fingerprint: 'changed' }) }).invoke(
      '书架',
    ),
    /向量检索不可用/,
  );
});
