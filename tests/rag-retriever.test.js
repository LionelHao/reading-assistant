import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { projectDocuments, toDocuments } from '../src/main/ai/rag/documents.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { buildIndex } from '../src/main/ai/rag/store.ts';
import { ProjectRetriever } from '../src/main/ai/rag/retriever.ts';

const part = (source, text) => splitDocuments(toDocuments({ kind: 'txt', title: source, source, text }));
const docs = [...part('a', '清单更新'), ...part('b', '文件修改'), ...part('c', '清单修改')];
const vec = (x, y) => [x, y, ...Array(1022).fill(0)];
const model = {
  fingerprint: 'test',
  embedDocuments: async () => [vec(0, 1), vec(1, 0), vec(0.8, 0.6)],
  embedQuery: async () => vec(1, 0),
};
async function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  await buildIndex(db, docs, model);
  return (options = {}, chunks = docs) =>
    new ProjectRetriever(db, chunks, { embeddings: async () => model, ...options });
}

test('LangChain invoke 返回原始 Document，融合优先两路命中，来源先于排序', async (t) => {
  const make = await setup(t);
  const query = '清单';
  for (const [mode, ids] of [
    ['keyword', ['a', 'c']],
    ['vector', ['b', 'c']],
    ['hybrid', ['c', 'a', 'b']],
  ]) {
    const hits = await make({ mode }).invoke(query);
    assert.deepEqual(
      hits.map((d) => d.metadata.source),
      ids,
    );
  }
  assert.deepEqual(await make({ source: 'a' }).invoke(query), docs.slice(0, 1));
  assert.deepEqual(await make({ source: '../../.env' }).invoke(query), []);
  assert.deepEqual(await make({ mode: 'keyword' }).invoke('" OR *!'), []);
});

test('版本失效先阻断，混合检索允许降级，显式向量检索不得偷换模式', async (t) => {
  const make = await setup(t);
  const fallback = t.mock.fn();
  const options = { onFallback: fallback, embeddings: async () => ({ ...model, fingerprint: 'new' }) };
  assert.equal((await make(options).invoke('清单')).length, 2);
  assert.equal(fallback.mock.callCount(), 1);
  await assert.rejects(make({ ...options, mode: 'vector' }).invoke('清单'), /向量检索不可用/);
  await assert.rejects(make({}, part('a', '新版')).invoke('清单'), /重新运行/);
  await assert.rejects(make({ signal: AbortSignal.abort() }).invoke('清单'), { name: 'AbortError' });
  await assert.rejects(make().invoke(' '), /问题/);
});

test('纯关键词模式在项目文档中找到原始命令，绝不连接模型', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const pages = projectDocuments(),
    chunks = splitDocuments(pages);
  await buildIndex(db, chunks);
  const embeddings = t.mock.fn();
  const hits = await new ProjectRetriever(db, chunks, {
    mode: 'keyword',
    source: 'prompts/README.md',
    embeddings,
  }).invoke('修改提示词后，怎样更新清单？');
  assert.equal(embeddings.mock.callCount(), 0);
  assert.ok(hits.some((hit) => hit.pageContent.includes('node scripts/check-prompts.js --update')));
  for (const hit of hits) {
    const { source, start, end } = hit.metadata;
    assert.equal(source, 'prompts/README.md');
    assert.equal(
      pages.find((p) => p.metadata.source === source).pageContent.slice(start, end),
      hit.pageContent,
    );
  }
});

test('单字在限定的正文范围内检索，不要求恰好处于分词边界', async (t) => {
  const make = await setup(t);
  assert.deepEqual(await make({ mode: 'keyword', source: 'a' }).invoke('单'), [docs[0]]);
  assert.deepEqual(await make({ mode: 'keyword', source: 'b' }).invoke('单'), []);
  assert.deepEqual(await make({ mode: 'keyword' }).invoke('更 件'), docs.slice(0, 2));
});
