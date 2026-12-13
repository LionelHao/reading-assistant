import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createFeishuInbox } from '../src/main/feishu-inbox.js';
import { createLibrary } from '../src/main/library.js';
import { createArchiveSync } from '../src/main/archive-sync.js';

const url = 'https://mp.weixin.qq.com/s/test';
const article = { source: url, finalUrl: url, title: '测试文章', html: '<p>本机保存的原文</p>', text: '本机保存的原文' };
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'reader-inbox-'));
  const database = join(root, 'imports', 'feishu.sqlite3');
  const library = createLibrary(join(root, 'library'));
  const calls = { fetched: 0, indexed: [], changes: 0, files: [] };
  library.addWeb = async source => {
    calls.fetched++;
    return library.addArticle({ ...article, source, finalUrl: source });
  };
  const sync = createArchiveSync({
    library, database: ':memory:',
    publisher: {
      snapshot: async () => ({ sha: 'synthetic', projects: [] }),
      async publish({ files }) {
        calls.files.push(...files);
        return { status: 'published', files: files.map(file => ({ path: file.path, url: 'https://example.org/archive' })) };
      },
    },
  });
  await sync.configure(true);
  const progress = {};
  const services = {
    database, library, sync, changed() { calls.changes++; },
    async indexNew(result) {
      calls.indexed.push(result.item.id);
      sync.enqueueDocument(result.item.id);
    },
    shelfStatus: () => ({ documents: progress }),
    cloudShelf: { hasArticle: () => true },
  };
  const inbox = createFeishuInbox(services);
  const db = new DatabaseSync(database);
  function insert(position = 0, link = url) {
    db.prepare('INSERT OR IGNORE INTO shelf_imports(mid,position,url,created_ms,updated_ms) VALUES(?,?,?,?,?)')
      .run('om_test', position, link, 10, 10);
  }
  const row = (position = 0) => db.prepare('SELECT * FROM shelf_imports WHERE position=?').get(position);
  t.after(async () => {
    await sync.run();
    inbox.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  return { calls, progress, library, services, inbox, db, insert, row };
}

test('飞书新链接通过资料库保存，重复请求和旧书架副本共用版本，回执追踪各个实际结果', async t => {
  const { inbox, services, library, row, calls, insert, progress } = await setup(t);
  insert();
  insert();
  await inbox.poll();
  assert.equal(row().state, 'ready');
  assert.equal(row().duplicate, 0);
  assert.equal(row().search_state, 'pending');
  const id = row().document;
  await services.sync.run();
  progress[id] = { total: 2, indexed: 2, keywords: 2, state: 'ready' };
  insert(1);
  await inbox.poll();
  assert.equal(row().search_state, 'ready');
  assert.equal(row().cloud_state, 'catalogued');
  assert.equal(row().github_state, 'published');
  assert.equal(row().github_url, 'https://example.org/archive');
  assert.equal(row(1).duplicate, 1);
  assert.equal(row(1).document, id);
  assert.equal(calls.changes, 2);
  assert.equal(calls.fetched, 1);
  assert.deepEqual(calls.indexed, [id, id]);
  assert.equal(calls.files.length, 2);
  assert.equal((await library.list()).items.length, 1);
  assert.equal(calls.files.find(file => file.path.endsWith('全文.txt')).bytes.toString(), article.text);
});

test('单独落盘的资料可补齐同步，过期租约能恢复，两个消费者只认领一次', async t => {
  const { db, inbox, services, library, row, calls, insert } = await setup(t);
  const { item } = await library.addArticle(article);
  insert();
  db.exec("UPDATE shelf_imports SET state='running', lease='stale', next_ms=1");
  const other = createFeishuInbox(services);
  try {
    await Promise.all([inbox.poll(), other.poll()]);
    await services.sync.run();
    assert.equal(row().document, item.id);
    assert.equal(calls.fetched, 0);
    assert.deepEqual(calls.indexed, [item.id]);
    assert.equal(services.sync.documentStatus(item.id).state, 'published');
  } finally {
    other.close();
  }
});

test('微信验证绑定已保存的地址，关闭窗口可继续，重入不会重复提交', async t => {
  const { inbox, library, row, calls, insert } = await setup(t);
  const challenge = () => { throw Object.assign(new Error(), { code: 'WECHAT_VERIFICATION_REQUIRED' }); };
  library.addWeb = challenge;
  insert();
  await inbox.poll();
  assert.equal(row().state, 'verification');
  assert.deepEqual(inbox.list(), [
    { mid: 'om_test', position: 0, state: 'verification', createdMs: 10, host: 'mp.weixin.qq.com' },
  ]);
  await inbox.resume('om_test', 0, challenge);
  assert.equal(row().state, 'verification');
  assert.equal(calls.indexed.length, 0);
  let opened = 0;
  const verify = async saved => { opened++; assert.equal(saved, url); return article; };
  await Promise.all([inbox.resume('om_test', 0, verify), inbox.resume('om_test', 0, verify)]);
  assert.equal(opened, 1);
  assert.equal(row().state, 'ready');
  assert.equal(calls.indexed.length, 1);
  assert.deepEqual(inbox.list(), []);
});

test('暂时失败有界退避，手动重试与同步失败相互独立', async t => {
  const { db, inbox, services, library, row, calls, progress, insert } = await setup(t);
  const original = library.addWeb;
  library.addWeb = async () => { throw new Error('offline'); };
  insert();
  for (const state of ['retry', 'retry', 'failed']) {
    db.exec('UPDATE shelf_imports SET next_ms=0');
    await inbox.poll();
    assert.equal(row().state, state);
    assert.equal(row().document, null);
  }
  library.addWeb = original;
  await services.sync.configure(false);
  await inbox.resume('om_test', 0);
  const id = row().document;
  progress[id] = { total: 2, keywords: 2, indexed: 0, state: 'offline' };
  services.cloudShelf.hasArticle = () => false;
  db.exec('UPDATE shelf_imports SET next_ms=1');
  await inbox.poll();
  assert.equal(row().github_state, 'disabled');
  assert.equal(row().search_state, 'keywords');
  assert.equal(row().cloud_state, 'failed');
  assert.equal(calls.fetched, 1);
});

test('拒绝非公开链接和损坏的旧条目，不能用目录存在代替正文核验', async t => {
  const { inbox, library, row, calls, insert } = await setup(t);
  insert(0, 'https://127.0.0.1/');
  insert(1);
  const { item } = await library.addArticle(article);
  await writeFile(library.bodyPath(item.id), '{}');
  await inbox.poll();
  await inbox.poll();
  assert.notEqual(row().state, 'ready');
  assert.notEqual(row(1).state, 'ready');
  assert.equal(calls.fetched, 0);
  assert.deepEqual(calls.indexed, []);
});
