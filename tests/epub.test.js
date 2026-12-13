import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises';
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

test('已有同步授权时 EPUB 入架、重启补扫和讨论均不触发发布', async (t) => {
  const { root, file, library } = await fixture(t);
  const writes = [];
  const sessions = [];
  const store = { all: async () => sessions };
  const publisher = {
    snapshot: async () => ({ projects: [] }),
    publish: async (input) => writes.push(input),
  };
  const sync = createArchiveSync({ database: ':memory:', library, publisher, discussionStore: store });
  await sync.configure(true);
  const { item } = await library.addFile(file);
  const portable = createPortableRag(library);
  assert.equal(portable.allowsDocument(item.id, item.id), true);
  assert.equal(portable.allowsDocument('another', item.id), false);
  const turn = { id: 'test', question: '测试', state: 'complete' };
  const session = { id: 'local', document: item.id, turns: [turn] };
  sessions.push(session);
  sync.enqueueDocument(item.id);
  sync.enqueueDiscussion(session, turn);
  await sync.start();
  await sync.run();
  assert.equal(sync.documentStatus(item.id).state, 'disabled');
  assert.throws(() => sync.approve(session), /暂不支持/);
  assert.deepEqual(sync.status().jobs, []);
  assert.deepEqual(writes, []);
  await createCloudShelf(join(root, 'cloud'), library, store).refresh();
  const cloud = join(root, 'cloud', 'books-v1');
  assert.deepEqual((await readdir(cloud)).sort(), ['catalog.json', 'excluded']);
  assert.deepEqual(JSON.parse(await readFile(join(cloud, 'catalog.json'), 'utf8')), {
    version: 1,
    books: [],
  });
});
