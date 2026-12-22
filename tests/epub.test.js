import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeEpub } from '../scripts/fixtures/epub.js';
import { createArchiveSync } from '../src/main/archive-sync.js';
import { createCloudShelf } from '../src/main/icloud-shelf.js';
import { createLibrary } from '../src/main/library.js';
import { createPortableRag } from '../src/main/portable-rag.js';
import { createShelfSearch } from '../src/main/shelf-search.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'reading-epub-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'book.EPUB');
  await writeEpub(file);
  return { root, file, library: createLibrary(root) };
}

test('EPUB 按 spine 顺序读正文和本地图片，原件、进度和版本号可回读', async (t) => {
  const { root, file, library } = await fixture(t);
  const { item, duplicate } = await library.addFile(file);
  assert.equal(duplicate, false);
  assert.equal(item.kind, 'epub');
  assert.equal(item.title, '林间小径');
  assert.equal(item.byline, '林青');
  assert.deepEqual(await library.original(item.id), await readFile(file));
  const copy = join(root, 'another.epub');
  await copyFile(file, copy);
  await library.saveLocation(item.id, { scroll: 234, progress: 40 });
  const reopened = createLibrary(root);
  assert.deepEqual(await reopened.addFile(copy), { item, duplicate: true });
  assert.deepEqual((await reopened.list()).items, [item]);
  const { body, location } = await reopened.get(item.id);
  assert.equal(location.scroll, 234);
  assert.equal(body.text, '清晨\n\n一片银杏叶。\n\n林间 & 溪流\n\n黄昏\n\n云雀归巢。');
  assert.deepEqual(
    body.blocks.flatMap((b) => (b.label ? [b.label] : [])),
    ['清晨', '黄昏'],
  );
  assert.equal(body.blocks.at(-1).end, body.text.length);
  assert.equal(body.images.length, 1);
  assert.match(body.images[0], /^data:image\/png;base64,/);
  assert.doesNotMatch(JSON.stringify(body), /invalid.example|fetch|不可见/);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const shelf = createShelfSearch(join(root, 'shelf.db'), reopened);
  try {
    await shelf.refresh();
    await shelf.whenIdle();
    const [hit] = await shelf.search('银杏叶', { only: item.id, semantic: false });
    assert.equal(hit.document, item.id);
    assert.equal(hit.page, null);
    assert.equal(hit.sourceStart, 0);
    assert.equal(hit.sourceEnd, body.text.length);
    assert.equal(hit.text, body.text.slice(hit.sourceStart, hit.sourceEnd));
  } finally {
    shelf.close();
  }
  await reopened.remove(item.id);
  assert.deepEqual((await reopened.list()).items, []);
});

test('EPUB 失败时不发表残缺条目或留下解压文件', async (t) => {
  const { root, file, library } = await fixture(t);
  await writeFile(file, 'not a zip');
  await assert.rejects(library.addFile(file), /EPUB 无法读取/);
  await truncate(file, 128 * 1024 * 1024 + 1);
  await assert.rejects(library.addFile(file), /128 MiB/);
  for (const [overrides, error] of [
    [{ 'META-INF/encryption.xml': '<encryption/>' }, /加密/],
    [{ 'OPS/b.xhtml': null }, /章节/],
    [{ 'OPS/b.xhtml': '<html><body>' }, /无法读取/],
    [{ 'OPS/b.xhtml': 'a'.repeat(8 * 1024 * 1024 + 1) }, /过大/],
    [
      {
        'OPS/text/a 1.xhtml': '<html><body/></html>',
        'OPS/b.xhtml': '<html><body><img src="leaf.png"/></body></html>',
      },
      /文字正文/,
    ],
    ...['../../secret', '%2e%2e/%2e%2e/secret', 'https://invalid.example/test'].map((href) => [
      {
        'OPS/book.opf': `<package><manifest><item id="a" href="${href}"/></manifest><spine><itemref idref="a"/></spine></package>`,
      },
      /章节路径/,
    ]),
  ]) {
    await writeEpub(file, overrides);
    await assert.rejects(library.addFile(file), error);
  }
  assert.deepEqual(await readdir(join(root, 'documents')), []);
});

test('095 EPUB 补齐划线与终态，知识库开关、提炼审批和回顾独立生效', async (t) => {
  const { root, file, library } = await fixture(t);
  const { item } = await library.addFile(file);
  const writes = [];
  const anchor = { scope:'selection', text:'清晨', start:0, end:2, highlighted:true };
  const createdAt = new Date().toISOString();
  const turn = { id: crypto.randomUUID(), question:'测试', reply:'答复', state:'complete', createdAt,
    sources:[{number:1, kind:'library', document:item.id, text:'私有摘录', localOnly:true}] };
  const session = { id:crypto.randomUUID(), document:item.id, createdAt, anchor, turns:[] };
  const store = { all: async () => [session] };
  const publisher = {
    snapshot: async () => ({ projects: [] }),
    publish: async (input) => {
      writes.push(input);
      return {status:'published', files:input.files.map(({path})=>({path}))};
    },
  };
  const sync = createArchiveSync({ database: ':memory:', library, publisher, discussionStore: store,
    distill: async () => ({ title:'获批观点', markdown:'清晨随想' }) });
  const portable = createPortableRag(library);
  assert.equal(portable.allowsDocument('another', item.id), false);
  const cloud = join(root, 'cloud', 'books-v1');
  const shelf = createCloudShelf(join(root, 'cloud'), library, store, undefined, portable);
  const manifest = async () => JSON.parse(await readFile(join(cloud, 'epubs-v1.json')));
  await shelf.refresh();
  assert.equal(portable.allowsDocument('another', item.id), true);
  assert.deepEqual((await manifest()).books[0].marks, [{session:session.id, anchor}]);
  session.turns.push(turn);
  await shelf.refresh();
  await shelf.refresh();
  const event = JSON.parse(await readFile(join(cloud, item.id, turn.id + '.json')));
  assert.deepEqual(event.turn.sources, []);
  assert.equal(event.session, session.id);
  assert.deepEqual((await manifest()).books[0].marks, []);
  assert.deepEqual(JSON.parse(await readFile(join(cloud, 'catalog.json'))).books, []);
  await sync.start();
  await sync.run();
  assert.deepEqual(writes, []);
  await sync.configure(true);
  await sync.run();
  await sync.start();
  await sync.run();
  assert.equal(sync.documentStatus(item.id).state, 'published');
  assert.equal(writes.length, 2);
  assert.ok(writes[0].files.some(f=>f.path.endsWith('/全文.txt') && f.bytes.toString().includes('银杏叶')));
  assert.ok(!writes[1].files[0].bytes.toString().includes('私有摘录'));
  assert.deepEqual(sync.viewpoints(), []);
  const approval = {...session, sessionId:session.id, approvedAt:createdAt, through:turn.id};
  sync.approve(approval);
  sync.approve(approval);
  await sync.run();
  assert.equal(writes.length, 3);
  assert.equal(sync.viewpoints()[0].title, '获批观点');
  assert.equal(sync.researchTurns()[0].token, turn.id);
});

test('093 已有十二本自动补齐、重启不重写、缺件重试、共享排除和新增', async t => {
  const { root, file, library } = await fixture(t);
  const folder = join(root, 'cloud');
  const cloud = join(folder, 'books-v1');
  const catalog = async () => JSON.parse(await readFile(join(cloud, 'epubs-v1.json'))).books;
  const refresh = () => createCloudShelf(folder, createLibrary(root), { all: async () => [] }).refresh();
  const add = async i => {
    await writeEpub(file, { 'OPS/b.xhtml': '<html><body><p>第' + i + '本</p></body></html>' });
    return (await library.addFile(file)).item.id;
  };
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(await add(i));
  await refresh();
  assert.deepEqual((await catalog()).map(b => b.id), [...ids].sort());
  const snapshot = join(cloud, ids[0], 'epub-v1.json');
  const before = await stat(snapshot);
  await refresh();
  assert.equal((await stat(snapshot)).ino, before.ino);
  await truncate(snapshot);
  await writeFile(join(cloud, 'excluded', '.' + ids[1] + '.json.icloud'), '{}');
  const newID = await add(12);
  await truncate(library.originalPath(newID));
  assert.match((await refresh()).message, /待重试/);
  assert.deepEqual(await readFile(snapshot), await readFile(library.bodyPath(ids[0])));
  await copyFile(file, library.originalPath(newID));
  await refresh();
  assert.deepEqual((await catalog()).map(b => b.id), [ids[0], ...ids.slice(2), newID].sort());
});
