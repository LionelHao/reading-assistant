import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toDocuments } from '../src/main/ai/rag/documents.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { buildIndex, tokens } from '../src/main/ai/rag/store.ts';

const chunks = (source, text) =>
  splitDocuments(toDocuments({ kind: 'markdown', title: source, source, text }));
const a = chunks('a.md', '管理提示词'),
  b = chunks('b.md', 'LangChain 搜索');
const model = {
  fingerprint: 'v1',
  embedDocuments: async (texts) => texts.map(() => [1, ...Array(1023).fill(0)]),
};

test('SQLite 关闭后可重新打开，按片段和模型版本复用，移除过期索引', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'reading-rag-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'db');
  const initial = new DatabaseSync(file);
  try {
    assert.equal((await buildIndex(initial, [...a, ...b], model)).embedded, 2);
  } finally {
    initial.close();
  }
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const update = await buildIndex(db, [...a, ...chunks('b.md', '新内容')], model);
  assert.deepEqual(update, { chunks: 2, embedded: 1, reused: 1, mode: 'hybrid' });
  assert.equal(db.prepare("SELECT id FROM terms WHERE terms MATCH 'langchain'").get(), undefined);
  assert.equal((await buildIndex(db, a, { ...model, fingerprint: 'v2' })).embedded, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM chunks').get().n, 1);
  assert.equal((await buildIndex(db, a, model)).reused, 0);
  assert.equal((await buildIndex(db, a, model)).reused, 1);
});

test('向量响应或事务中途失败时，两张表仍保留上一版', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  await buildIndex(db, a);
  await assert.rejects(buildIndex(db, [], model), /保留/);
  await assert.rejects(buildIndex(db, b, { ...model, embedDocuments: async () => [] }), /不匹配/);
  await assert.rejects(buildIndex(db, b, { ...model, embedDocuments: async () => [[0]] }));
  await assert.rejects(buildIndex(db, [...b, ...b]), /UNIQUE/);
  assert.equal(db.prepare('SELECT id FROM chunks').get().id, a[0].id);
  assert.equal(db.prepare("SELECT id FROM terms WHERE terms MATCH '提示'").get().id, a[0].id);
  assert.deepEqual(tokens('提示词 API_key １２'), ['提示', '示词', 'api_key', '12']);
});

test('同版缓存损坏后只重算损坏的向量', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const both = [...a, ...b];
  await buildIndex(db, both, model);
  for (const value of ['[0]', '{']) {
    db.prepare('UPDATE chunks SET vector=? WHERE source=?').run(value, 'a.md');
    const result = await buildIndex(db, both, model);
    assert.equal(result.reused, 1);
    assert.equal(result.embedded, 1);
  }
  assert.equal((await buildIndex(db, both, model)).reused, 2);
});
