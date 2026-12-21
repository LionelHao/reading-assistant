import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createShelfSearch } from '../src/main/shelf-search.js';
import { chapterPromptRevision } from '../src/main/ai/prompts/index.ts';

async function isolatedPath(t) {
  const root = await mkdtemp(join(tmpdir(), 'reading-readonly-shelf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'shelf.sqlite3');
}

const scope = { allowedDocuments: ['article', 'book'], distinctPages: true, perDocumentLimit: 3, limit: 7 };
async function shelfPair(t) {
  const path = await isolatedPath(t);
  const items = new Map([
    ['book', { kind: 'txt', text: 'alpha beta' }],
    ['article', { kind: 'web', text: 'neighbor' }],
    ['local', { kind: 'epub', text: 'alpha PRIVATE' }],
  ]);
  const state = { digest: 'fixture', calls: [], scored: [], stages: {} };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    state.calls.push(url);
    assert.equal(init.redirect, 'error');
    if (url === 'http://127.0.0.1:11434/api/tags') {
      return Response.json({ models: [{ name: 'bge-m3:latest', digest: state.digest }] });
    }
    assert.equal(url, 'http://127.0.0.1:11434/api/embed');
    const { input } = JSON.parse(init.body);
    return Response.json({
      embeddings: input.map((text) =>
        text.includes('beta') ? [0, 1, ...Array(1022).fill(0)] : [1, ...Array(1023).fill(0)],
      ),
    });
  });
  const library = {
    list: async () => ({ items: [...items].map(([id, { kind }]) => ({ id, kind, title: id })) }),
    text: async (id) => ({ body: { text: items.get(id).text } }),
  };
  const reranker = async (_, passages) => {
    state.scored.push(passages);
    return passages.map((text) => (text === 'neighbor' ? 2 : 1));
  };
  const writer = createShelfSearch(path, library, { reranker });
  async function refresh() {
    await writer.refresh();
    await writer.whenIdle();
  }
  await refresh();
  state.calls.length = 0;
  const reader = (score = reranker, options = {}) => {
    const instance = createShelfSearch(path, null, {
      readOnly: true,
      onStage(stage, status) {
        state.stages[stage] = status;
      },
      reranker: score,
      ...options,
    });
    t.after(() => instance.close());
    return instance;
  };
  const db = new DatabaseSync(path);
  t.after(() => {
    writer.close();
    db.close();
  });
  return { writer, reader, db, refresh, items, state, path };
}

test('只读打开绝不创建或迁移旧库', async (t) => {
  const path = await isolatedPath(t);
  assert.throws(() => createShelfSearch(path, null, { readOnly: true }));
  assert.equal(existsSync(path), false);
  const old = new DatabaseSync(path);
  old.exec('CREATE TABLE documents(id TEXT PRIMARY KEY)');
  old.close();
  const before = await readFile(path);
  assert.throws(() => createShelfSearch(path, null, { readOnly: true }));
  assert.deepEqual(await readFile(path), before);
});

test('退出桌面后重开只读书架，四种模式分别与桌面同序，范围先于召回和精排', async (t) => {
  const { writer, reader, state, db } = await shelfPair(t);
  const modes = {
    keyword: ['book'],
    semantic: ['article'],
    hybrid: ['book', 'article'],
    deep: ['article', 'book'],
  };
  const expected = {};
  for (const [mode, ids] of Object.entries(modes)) {
    expected[mode] = await writer.search('alpha', { ...scope, mode });
    assert.deepEqual(
      expected[mode].map((hit) => hit.document),
      ids,
    );
  }
  const initial = writer.snapshot([...scope.allowedDocuments, 'missing']);
  assert.deepEqual(
    initial.map((entry) => entry.complete),
    [true, true, false],
  );
  writer.close();
  const version = db.prepare('PRAGMA data_version').get();
  state.calls.length = 0;
  for (const mode of Object.keys(modes)) {
    const shelf = reader();
    assert.equal(shelf.refresh, undefined);
    assert.deepEqual(shelf.snapshot([...scope.allowedDocuments, 'missing']), initial);
    assert.deepEqual(await shelf.search('alpha', { mode }), []);
    assert.deepEqual(await shelf.search('alpha', { allowedDocuments: [], mode }), []);
    assert.deepEqual(await shelf.search('alpha', { ...scope, mode }), expected[mode]);
    assert.equal(state.stages.embedding, mode === 'keyword' ? 'disabled' : 'ok');
    assert.equal(state.stages.rerank, mode === 'deep' ? 'ok' : 'disabled');
    if (mode === 'keyword') assert.deepEqual(state.calls, []);
    shelf.close();
  }
  assert.deepEqual(state.scored, [
    ['alpha beta', 'neighbor'],
    ['alpha beta', 'neighbor'],
  ]);
  assert.deepEqual(db.prepare('PRAGMA data_version').get(), version);
});

test('模型摘要不匹配时保留关键词和旧向量，精排出错时保留融合顺序', async (t) => {
  const { reader, db, state } = await shelfPair(t);
  const shelf = reader(async () => [NaN]);
  const before = db.prepare('SELECT vector FROM snippets').all();
  state.digest = 'replacement';
  const hits = await shelf.search('alpha', { ...scope, mode: 'hybrid' });
  assert.deepEqual(
    hits.map((h) => h.document),
    ['book'],
  );
  assert.equal(state.stages.embedding, 'offline');
  assert.deepEqual(await shelf.search('alpha', { ...scope, mode: 'semantic' }), []);
  assert.ok(state.calls.every((url) => url.endsWith('tags')));
  assert.deepEqual(db.prepare('SELECT vector FROM snippets').all(), before);
  state.digest = 'fixture';
  const degraded = await shelf.search('alpha', { ...scope, mode: 'deep' });
  assert.deepEqual(
    degraded.map((h) => h.document),
    ['book', 'article'],
  );
  assert.deepEqual(state.stages, { embedding: 'ok', rerank: 'fallback' });
});

test('精排期间同库发生增删，旧证据失效，新内容与修复代次可见', async (t) => {
  const { items, refresh, reader, db } = await shelfPair(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const shelf = reader(async () => {
    started.resolve();
    await release.promise;
    return [1, 2];
  });
  const pending = shelf.search('alpha', { ...scope, mode: 'deep' });
  await started.promise;
  items.delete('article');
  items.set('new', { kind: 'web', text: 'alpha replacement' });
  await refresh();
  release.resolve();
  assert.deepEqual(
    (await pending).map((h) => h.document),
    ['book'],
  );
  assert.deepEqual(
    shelf.snapshot(['article', 'new']).map((row) => row.complete),
    [false, true],
  );
  assert.equal((await shelf.search('replacement', { only: 'new', mode: 'keyword' }))[0].document, 'new');
  const [initial] = shelf.snapshot(['book']);
  db.exec("DELETE FROM keywords WHERE rowid IN (SELECT id FROM snippets WHERE document='book')");
  assert.equal(shelf.snapshot(['book'])[0].complete, false);
  await refresh();
  assert.deepEqual(shelf.snapshot(['book'])[0], initial);
  items.set('book', { kind: 'txt', text: 'revised document' });
  db.exec("DELETE FROM snippets WHERE document='book'");
  await refresh();
  assert.notEqual(shelf.snapshot(['book'])[0].version, initial.version);
  assert.deepEqual(await shelf.search('alpha', { only: 'book', mode: 'keyword' }), []);
  assert.equal(
    (await shelf.search('revised', { only: 'book', mode: 'keyword' }))[0].text,
    'revised document',
  );
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('只读 PDF 检索核对章节任务和位置，只读既有原文，不重建笔记缓存', async (t) => {
  const { reader, db, state, path } = await shelfPair(t);
  db.exec(`
    UPDATE snippets SET page=3, section=1, section_path='第1章 示例',
      source_start=5, source_end=15 WHERE document='book';
    INSERT INTO book_sections VALUES('book',0,1,NULL,'第1章 示例','第1章 示例',3,0,'heading');
    INSERT INTO book_index_jobs VALUES('book',2,'building');
  `);
  const shelf = reader();
  assert.equal(shelf.snapshot(['book'])[0].complete, false);
  db.exec("UPDATE book_index_jobs SET state='ready',version=1");
  assert.equal(shelf.snapshot(['book'])[0].complete, false);
  db.exec('UPDATE book_index_jobs SET version=2');
  assert.equal(shelf.snapshot(['book'])[0].complete, true);
  const [group] = await shelf.searchBook('book', [{ query: 'alpha', sectionHint: '第1章' }], undefined, {
    mode: 'keyword',
  });
  const [source] = group.sources;
  assert.equal(source.page, 3);
  assert.equal(source.sectionPath, '第1章 示例');
  assert.equal('12345alpha beta'.slice(source.sourceStart, source.sourceEnd), source.text);
  assert.deepEqual(state.calls, []);
  const [weak] = await shelf.searchBook('book', [{ query: 'unknown' }], undefined, {
    mode: 'semantic',
    notes: () => assert.fail('不调用桌面章节任务'),
  });
  assert.deepEqual(weak.sources, []);
  assert.equal(db.prepare('SELECT count(*) n FROM book_note_vectors').get().n, 0);

  const chapterPath = path + '.chapters';
  const cache = new DatabaseSync(chapterPath);
  t.after(() => cache.close());
  cache.exec(
    'CREATE TABLE chapter_study (key TEXT, document TEXT, chapter INTEGER, model TEXT, state TEXT, result TEXT)',
  );
  const model = 'a'.repeat(64);
  const key = createHash('sha256')
    .update(JSON.stringify([chapterPromptRevision, model, 'book', '第1章 示例', [[3, 5, 15, 'alpha beta']]]))
    .digest('hex');
  const draft = {
    summary: [{ text: 'PRIVATE 摘要', refs: [1] }],
    points: [{ title: 'PRIVATE', aliases: ['alternative'], kind: '概念', text: '说明', refs: [1] }],
  };
  cache
    .prepare('INSERT INTO chapter_study VALUES(?,?,?,?,?,?)')
    .run(key, 'book', 1, model, 'ready', JSON.stringify(draft));
  const withHints = reader(undefined, { chapterPath });
  const search = async () =>
    (await withHints.searchBook('book', [{ query: 'alternative' }], undefined, { mode: 'deep' }))[0];
  const hinted = await search();
  assert.deepEqual(hinted.sources, [source]);
  assert.doesNotMatch(JSON.stringify(hinted), /PRIVATE/);
  assert.equal(db.prepare('SELECT count(*) n FROM book_note_vectors').get().n, 0);
  cache.exec("UPDATE chapter_study SET key='untrusted'");
  assert.deepEqual((await search()).sources, []);
});

test('按设备授权提供短期向量缓存，无资料时不探测模型，按摘要失效且限制容量', async (t) => {
  const { reader, db, state } = await shelfPair(t);
  const vectorCache = new Map();
  const first = reader(undefined, { vectorCache });
  assert.equal(await first.vectorState([]), false);
  assert.equal(await first.vectorState(['missing']), false);
  assert.deepEqual(state.calls, []);
  assert.equal(await first.vectorState(['book']), true);
  const query = 'PRIVATE keyword';
  const search = (shelf, q = query) => shelf.search(q, { ...scope, mode: 'hybrid' });
  const calls = () => state.calls.filter((url) => url.endsWith('/embed')).length;
  await search(first);
  await search(reader(undefined, { vectorCache }));
  assert.equal(calls(), 1);
  assert.equal(vectorCache.size, 1);
  assert.match([...vectorCache.keys()][0], /^[0-9a-f]{64}$/);
  await search(reader(undefined, { vectorCache: new Map() }));
  assert.equal(calls(), 2);
  state.digest = 'new-model';
  assert.equal(await first.vectorState(['book']), false);
  await search(first);
  assert.equal(state.stages.embedding, 'offline');
  db.exec("UPDATE metadata SET value='new-model' WHERE key='model'");
  await search(first);
  assert.equal(calls(), 3);
  for (let i = 0; i < 17; i++) await search(first, query + i);
  assert.equal(vectorCache.size, 16);
  await search(first);
  assert.equal(calls(), 21);
});
