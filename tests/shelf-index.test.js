import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createShelfSearch } from '../src/main/shelf-search.js';

async function fixture(t, ids) {
  const root = await mkdtemp(join(tmpdir(), 'shelf-recovery-'));
  const path = join(root, 'shelf.sqlite3');
  const state = { ids, online: true, digest: 'fixture-one', batches: [], reads: [], failures: new Set() };
  const library = {
    list: async () => ({ items: state.ids.map((id) => ({ id, title: 'PRIVATE_TITLE_' + id, kind: 'txt' })) }),
    text: async (id) => {
      state.reads.push(id);
      if (state.failures.has(id)) throw new Error('PRIVATE_FILE');
      return { body: { pages: id === 'empty' ? [' '] : ['alpha ' + id, 'beta ' + id, 'gamma ' + id] } };
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url === 'http://127.0.0.1:11434/api/tags') {
      if (!state.online) return new Response(null, { status: 503 });
      return Response.json({ models: [{ name: 'bge-m3:latest', digest: state.digest }] });
    }
    assert.equal(url, 'http://127.0.0.1:11434/api/embed');
    const { input } = JSON.parse(init.body);
    state.batches.push(input);
    if (state.onBatch) return state.onBatch(input, init.signal);
    return Response.json({ embeddings: input.map(() => [1, ...Array(1023).fill(0)]) });
  });
  const shelf = createShelfSearch(path, library);
  const db = new DatabaseSync(path);
  t.after(async () => {
    shelf.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  async function refresh() {
    await shelf.refresh();
    await shelf.whenIdle();
    return shelf.status().documents;
  }
  return { shelf, library, state, db, refresh };
}

test('逐本隔离坏原文，恢复漏登项，保留空资料状态和已有向量', async (t) => {
  const { shelf, state, db, refresh } = await fixture(t, ['bad', 'good', 'empty']);
  state.failures.add('bad');
  const first = await refresh();
  assert.equal(first.bad.state, 'failed');
  assert.equal(first.good.state, 'ready');
  assert.equal(first.empty.state, 'empty');
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE/);
  assert.equal(shelf.status().indexed, 3);
  const original = db.prepare("select id,vector from snippets where document='good' order by id").all();
  state.failures.clear();
  state.ids.push('new');
  const second = await refresh();
  assert.equal(second.bad.state, 'ready');
  assert.equal(second.new.state, 'ready');
  assert.equal(state.reads.filter((id) => id === 'good').length, 1);
  await Promise.all([shelf.refresh(), shelf.refresh(), shelf.refresh()]);
  await shelf.whenIdle();
  assert.equal(state.batches.flat().length, 9);
  assert.deepEqual(
    db.prepare("select id,vector from snippets where document='good' order by id").all(),
    original,
  );
  state.ids = ['good'];
  await refresh();
  for (const table of ['snippets', 'keywords'])
    assert.equal(db.prepare('select count(*) n from ' + table).get().n, 3);
  assert.equal(db.prepare("select count(*) n from metadata where key like 'coverage/%'").get().n, 1);
});

test('逐项补齐词项和损坏向量，识别切片部分丢失及模型版本改变', async (t) => {
  const { shelf, state, db, refresh } = await fixture(t, ['one', 'two']);
  await refresh();
  const [a, b, c, d, e, f] = db
    .prepare('select id from snippets order by id')
    .all()
    .map((row) => row.id);
  db.prepare('delete from keywords where rowid=?').run(a);
  const nan = new Float32Array(1024);
  nan[0] = NaN;
  const update = db.prepare('update snippets set vector=? where id=?');
  for (const [id, value] of [
    [b, null],
    [c, new Uint8Array(7)],
    [d, nan],
    [e, new Float32Array(1024)],
  ])
    update.run(value, id);
  const preserved = db.prepare('select vector from snippets where id=?').get(f);
  state.batches = [];
  const repaired = await refresh();
  assert.equal(repaired.one.state, 'ready');
  assert.equal(repaired.two.state, 'ready');
  assert.equal(state.batches.flat().length, 4);
  assert.deepEqual(db.prepare('select vector from snippets where id=?').get(f), preserved);
  assert.equal((await shelf.search('alpha', { only: 'one', semantic: false }))[0].page, 1);
  db.prepare('delete from snippets where id=?').run(c);
  const rebuilt = await refresh();
  assert.deepEqual(rebuilt.one, { state: 'ready', total: 3, indexed: 3, keywords: 3 });
  assert.equal(db.prepare('select count(*) n from keywords').get().n, 6);
  db.exec("delete from snippets where document='two'");
  assert.equal((await refresh()).two.total, 3);
  state.digest = 'fixture-two';
  state.batches = [];
  await refresh();
  assert.equal(state.batches.flat().length, 6);
  assert.equal(db.prepare("select value from metadata where key='model'").get().value, state.digest);
});

test('离线和暂时无法读取的原文自动退避恢复，关闭后停止重试', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { shelf, state, refresh } = await fixture(t, ['good', 'bad']);
  state.online = false;
  state.failures.add('bad');
  const before = await refresh();
  assert.equal(before.good.state, 'offline');
  assert.equal(before.bad.state, 'failed');
  assert.equal((await shelf.search('alpha', { only: 'good' })).length, 1);
  state.failures.clear();
  t.mock.timers.tick(14999);
  assert.equal(state.reads.length, 2);
  t.mock.timers.tick(1);
  await shelf.whenIdle();
  assert.equal(shelf.status().documents.bad.state, 'offline');
  state.online = true;
  t.mock.timers.tick(30000);
  await shelf.whenIdle();
  assert.equal(shelf.status().indexed, 6);
  assert.equal(shelf.status().documents.good.state, 'ready');
  state.online = false;
  await refresh();
  const calls = globalThis.fetch.mock.callCount();
  shelf.close();
  t.mock.timers.tick(600000);
  assert.equal(globalThis.fetch.mock.callCount(), calls);
});

test('删除资料和退出时中止挂起请求，迟到的响应不能回写', async (t) => {
  const { shelf, state, db } = await fixture(t, ['removed']);
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  state.onBatch = async (_input, signal) => {
    started.resolve(signal);
    return pending.promise;
  };
  await shelf.refresh();
  const signal = await started.promise;
  state.ids = [];
  await shelf.refresh();
  await shelf.whenIdle();
  assert.equal(signal.aborted, true);
  pending.resolve(Response.json({ embeddings: Array(3).fill(Array(1024).fill(1)) }));
  assert.equal(db.prepare('select count(*) n from snippets').get().n, 0);
  state.ids = ['stopped'];
  const next = Promise.withResolvers();
  state.onBatch = async (_input, signal) => {
    next.resolve(signal);
    return new Promise(() => {});
  };
  await shelf.refresh();
  const stopped = await next.promise;
  shelf.close();
  await shelf.whenIdle();
  assert.equal(stopped.aborted, true);
});

test('单本嵌入失败不阻塞后续书籍，手动重试只写缺口', async (t) => {
  const { state, refresh } = await fixture(t, ['bad', 'good']);
  state.onBatch = async (input) => {
    if (input[0].includes('_bad')) return Response.json({ embeddings: [[1]] });
    return Response.json({ embeddings: input.map(() => Array(1024).fill(1)) });
  };
  const before = await refresh();
  assert.equal(before.bad.state, 'partial');
  assert.equal(before.bad.keywords, 3);
  assert.equal(before.good.state, 'ready');
  state.onBatch = null;
  state.batches = [];
  const after = await refresh();
  assert.equal(after.bad.state, 'ready');
  assert.equal(state.batches.flat().length, 3);
});

test('清单暂时不可读时保留旧索引，自动恢复后清除失败标记', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { shelf, library, db, refresh } = await fixture(t, ['one']);
  await refresh();
  const list = library.list;
  library.list = async () => {
    throw new Error('PRIVATE_LIST');
  };
  await assert.rejects(shelf.refresh(), /PRIVATE_LIST/);
  assert.equal(shelf.status().refreshFailed, true);
  assert.equal(db.prepare('select count(*) n from snippets').get().n, 3);
  library.list = list;
  t.mock.timers.tick(15000);
  await shelf.whenIdle();
  assert.equal(shelf.status().refreshFailed, false);
  assert.equal(shelf.status().documents.one.state, 'ready');
});
