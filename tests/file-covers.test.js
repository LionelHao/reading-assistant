import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { writeEpub } from '../scripts/fixtures/epub.js';
import { createLibrary } from '../src/main/library.js';
import { createBookCover, createFileCovers } from '../src/renderer/book-covers.js';

async function shelf(t) {
  const root = await mkdtemp(join(tmpdir(), 'reading-covers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function book({ metadata = '', manifest = '', guide = '' }) {
  return `<package><metadata>${metadata}</metadata>
    <manifest><item id="b" href="b.xhtml"/>${manifest}</manifest>
    <spine><itemref idref="b"/></spine>${guide}</package>`;
}

test('081 AC-1 EPUB 3、EPUB 2、封面页均可从旧书架原件读取，不改正文或书架', async (t) => {
  const root = await shelf(t);
  const path = join(root, 'book.epub');
  const picture = await readFile(new URL('../src/renderer/assets/reading-hero.jpg', import.meta.url));
  const manifest = '<item id="art" href="images/front%20page.jpg"/>';
  for (const options of [
    { manifest: '<item id="art" properties="other cover-image" href="images/front%20page.jpg"/>' },
    { manifest, metadata: '<meta name="cover" content="art"/>' },
    { manifest, guide: '<guide><reference type="cover" href="text/title.xhtml#cover"/></guide>' },
    { manifest: '<item id="cover" href="text/title.xhtml"/>' },
  ]) {
    await writeEpub(path, {
      'OPS/book.opf': book(options),
      'OPS/images/front page.jpg': picture,
      'OPS/text/title.xhtml':
        '<html><body><svg><image xlink:href="../images/front%20page.jpg"/></svg></body></html>',
    });
    const { item } = await createLibrary(root).addFile(path);
    const reopened = createLibrary(root);
    const before = await reopened.list();
    assert.equal((await reopened.get(item.id)).body.images.length, 0);
    assert.equal(await reopened.cover(item.id), 'data:image/jpeg;base64,' + picture.toString('base64'));
    assert.deepEqual(await reopened.list(), before);
    assert.deepEqual(await reopened.original(item.id), await readFile(path));
  }
});

test('081 AC-1 不猜正文首图，不读取外链、越界、脚本、伪图片或超限封面', async (t) => {
  const root = await shelf(t);
  const library = createLibrary(root);
  const path = join(root, 'book.epub');
  await writeEpub(path);
  const { item } = await library.addFile(path);
  assert.equal(await library.cover(item.id), null);
  for (const href of [
    'https://example.invalid/leaf.png',
    '../../leaf.png',
    'missing.png',
    'fake.jpg',
    'big.png',
  ]) {
    await writeEpub(path, {
      'OPS/book.opf': book({ manifest: '<item id="book" properties="cover-image" href="' + href + '"/>' }),
      'OPS/fake.jpg': '<svg><script>throw Error()</script></svg>',
      'OPS/big.png': href === 'big.png' ? Buffer.alloc(8 * 1024 * 1024 + 1) : null,
    });
    const { item } = await library.addFile(path);
    if (href === 'big.png') await assert.rejects(library.cover(item.id), /过大/);
    else assert.equal(await library.cover(item.id), null);
  }
  await assert.rejects(library.cover('../book.epub'), /标识无效/);
});

test('081 AC-2 旧 PDF 仅取首页，首页空白时不取后页，不依赖正文或 OCR', async (t) => {
  const root = await shelf(t);
  const library = createLibrary(root);
  const pdf = await readFile(new URL('./fixtures/scanned-table.pdf', import.meta.url));
  const id = 'a'.repeat(64);
  const dir = join(root, 'documents', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'info.json'), JSON.stringify({ id, kind: 'pdf' }));
  await writeFile(join(dir, 'original'), pdf);
  assert.match(await library.cover(id), /^data:image\/jpeg;base64,\/9j/);
  // Move the blank third page to the front without changing the xref offsets.
  const blank = pdf.toString('latin1').replace('[4 0 R 8 0 R 12 0 R]', '[12 0 R 8 0 R 4 0 R]');
  await writeFile(join(dir, 'original'), blank, 'latin1');
  assert.equal(await library.cover(id), null);
  assert.deepEqual((await readdir(dir)).sort(), ['info.json', 'original']);
  await writeFile(join(dir, 'info.json'), JSON.stringify({ id: 'b'.repeat(64), kind: 'pdf' }));
  await assert.rejects(library.cover(id), /版本不匹配/);
});

test('081 AC-3 只加载可见书，异步重排保留标星和回退，不串图或重复读取', async (t) => {
  const { window } = new JSDOM();
  globalThis.document = window.document;
  let visible;
  globalThis.IntersectionObserver = class {
    constructor(callback) {
      visible = (target) => callback([{ target, isIntersecting: true }]);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  t.after(() => {
    window.close();
    delete globalThis.document;
    delete globalThis.IntersectionObserver;
  });
  window.HTMLImageElement.prototype.decode = async function () {
    if (this.src.endsWith('broken')) throw new Error('invalid');
  };
  const pending = Promise.withResolvers();
  const calls = [];
  const covers = createFileCovers(async (id) => {
    calls.push(id);
    if (id === 'bad') return 'data:image/jpeg;base64,broken';
    if (id === 'missing') throw new Error('missing');
    return pending.promise;
  });
  function card(id) {
    const parent = document.createElement('button');
    parent.dataset.book = id;
    const cover = createBookCover({ title: id }, 0);
    const star = document.createElement('span');
    star.className = 'book-star';
    cover.append(star);
    parent.append(cover);
    document.body.append(parent);
    covers.watch(cover);
    return cover;
  }
  const old = card('a');
  card('offscreen');
  assert.deepEqual(calls, []);
  visible(old);
  covers.reset();
  document.body.replaceChildren();
  const bad = card('bad');
  const missing = card('missing');
  const current = card('a');
  visible(bad);
  visible(missing);
  assert.deepEqual(calls, ['a', 'bad']);
  assert.ok(current.querySelector('svg'));
  pending.resolve('data:image/jpeg;base64,valid');
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(old.querySelector('svg'));
  for (const fallback of [bad, missing]) {
    assert.ok(fallback.querySelector('svg'));
    assert.ok(fallback.style.backgroundImage.includes('cover-01'));
  }
  assert.ok(current.querySelector('img'));
  assert.ok(current.querySelector('.book-star'));
  assert.equal(current.querySelector('svg'), null);
  document.body.replaceChildren();
  assert.ok(card('a').querySelector('img'));
  assert.deepEqual(calls, ['a', 'bad', 'missing']);
});
