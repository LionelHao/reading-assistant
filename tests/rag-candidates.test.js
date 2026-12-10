import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { toDocuments } from '../src/main/ai/rag/documents.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { buildIndex } from '../src/main/ai/rag/store.ts';
import { ProjectRetriever } from '../src/main/ai/rag/retriever.ts';

const vector = (score) => [score, Math.sqrt(1 - score ** 2), ...Array(1022).fill(0)];

async function fixture(t) {
  // 两路各有 29 个单独命中，最后两条在两路中都排第 30、31 名。
  const pages = Array.from({ length: 60 }, (_, i) => {
    const source = 'doc-' + i;
    const text = i < 29 || i >= 58 ? '清单' : '资料';
    return toDocuments({ kind: 'txt', title: source, source, text })[0];
  });
  const chunks = splitDocuments(pages);
  const model = {
    fingerprint: 'mock',
    embedDocuments: async () => chunks.map((_, i) => vector(i < 29 ? 0.44 : i < 58 ? 1 : 0.45)),
    embedQuery: t.mock.fn(async () => vector(1)),
  };
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  await buildIndex(db, chunks, model);
  const make = (options = {}) =>
    new ProjectRetriever(db, chunks, { candidates: true, embeddings: async () => model, ...options });
  return { make, chunks, model };
}

test('第 13 课 · 两路分别取 30，RRF 优先双路命中，去重后最多保留 30 个原始片段', async (t) => {
  const { make, chunks, model } = await fixture(t);
  const hits = await make().invoke('清单');
  assert.equal(model.embedQuery.mock.callCount(), 1);
  assert.equal(hits.length, 30);
  assert.equal(new Set(hits.map((d) => d.id)).size, 30);
  assert.equal(hits[0], chunks[58]);
  assert.ok(!hits.includes(chunks[59]));
  const original = await make({ candidates: false }).invoke('清单');
  assert.equal(original.length, 5);
  assert.ok(!original.includes(chunks[58]));
});

test('第 13 课 · 先限定来源，保留第 31 名，低于向量阈值的空结果不补齐', async (t) => {
  const { make, chunks, model } = await fixture(t);
  assert.deepEqual(await make({ source: 'missing' }).invoke('清单'), []);
  assert.equal(model.embedQuery.mock.callCount(), 0);
  assert.deepEqual(await make({ source: 'doc-59' }).invoke('清单'), [chunks[59]]);
  assert.deepEqual(await make({ source: 'doc-0' }).invoke('无关'), []);
  assert.deepEqual(await make({ source: 'doc-0' }).invoke('单'), [chunks[0]]);
});

test('第 13 课 · 候选检索拒绝单路、向量降级和已取消的请求', async (t) => {
  const { make, model } = await fixture(t);
  for (const mode of ['keyword', 'vector']) {
    await assert.rejects(make({ mode }).invoke('清单'), /混合检索/);
  }
  const onFallback = t.mock.fn();
  const embeddings = async () => ({ ...model, fingerprint: 'changed' });
  await assert.rejects(make({ embeddings, onFallback }).invoke('清单'), /向量检索不可用/);
  assert.equal(onFallback.mock.callCount(), 0);
  await assert.rejects(make({ signal: AbortSignal.abort() }).invoke('清单'), { name: 'AbortError' });
  assert.equal(model.embedQuery.mock.callCount(), 0);
});
