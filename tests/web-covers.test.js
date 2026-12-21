import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLibrary } from '../src/main/library.js';
import { extractArticleHtml } from '../src/main/web-import.js';

const url = new URL('https://example.org/posts/test');
const image = await readFile(new URL('../src/renderer/assets/reading-hero.jpg', import.meta.url));
const text = '小河穿过树林，傍晚的光映在水面。沿着小路走了半个钟头。'.repeat(6);
const article = {
  title: '河岸',
  byline: '作者',
  importMethod: 'local',
  source: url.href,
  finalUrl: url.href,
  html: '<p>' + text + '</p>',
  text,
};
const page = (head, lead = '') =>
  '<title>河岸</title>' + head + '<article>' + lead + article.html + '</article>';
const meta =
  '<meta property="og:image" content="/front.jpg"><meta name="twitter:image" content="/later.jpg">';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'web-cover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('084 AC-1 优先使用声明，复用正文请求，独立封面不插入正文', async () => {
  const hits = [];
  const imageClient = async (url, options) => {
    hits.push([url.href, options.redirect, options.headers]);
    return new Response(image, { headers: { 'content-type': 'image/jpeg' } });
  };
  const first = await extractArticleHtml(url, url, page(meta, '<img src="/front.jpg">'), { imageClient });
  assert.deepEqual(first.webCover, image);
  assert.match(first.html, /data:image\/jpeg;base64,/);
  assert.deepEqual(hits, [['https://example.org/front.jpg', 'manual', { accept: 'image/*' }]]);
  const second = await extractArticleHtml(
    url,
    url,
    page('<meta name="twitter:image" content="header.jpg">'),
    { imageClient },
  );
  assert.deepEqual(second.webCover, image);
  assert.doesNotMatch(second.html, /<img/);
  assert.equal(hits[1][0], 'https://example.org/posts/header.jpg');
  await extractArticleHtml(url, url, page(meta), {
    textOnly: true,
    signal: AbortSignal.timeout(2000),
    imageClient,
  });
  assert.equal(hits.length, 2);
});

test('084 AC-1 内网地址、重定向、超限、错误响应均不阻止正文导入', async () => {
  const hits = [];
  for (const result of [
    () => Response.redirect('http://127.0.0.1/private'),
    () => new Response('svg', { headers: { 'content-type': 'image/svg+xml' } }),
    () => new Response(image, { headers: { 'content-type': 'image/jpeg', 'content-length': '1048577' } }),
    () => new Response(null, { status: 404 }),
    () => {
      throw Error('offline');
    },
  ]) {
    const data = await extractArticleHtml(url, url, page(meta), {
      imageClient: async (u) => {
        hits.push(u.href);
        return result();
      },
    });
    assert.equal(data.webCover, undefined);
    assert.equal(data.text, text);
  }
  await extractArticleHtml(url, url, page('<meta property="og:image" content="http://10.0.0.1/">'), {
    imageClient: async (u) => hits.push(u.href),
  });
  assert.deepEqual(hits, Array(5).fill('https://example.org/front.jpg'));
});

test('084 AC-2 新导入后只在本机读图，补图保留正文、版本与书架状态', async (t) => {
  const root = await fixture(t);
  const library = createLibrary(root);
  const { item } = await library.addArticle(article);
  assert.equal(await library.cover(item.id), null);
  await library.setStarred(item.id, true);
  const before = await library.list();
  const version = await readFile(library.bodyPath(item.id));
  const result = await library.addArticle({ ...article, webCover: image });
  assert.equal(result.duplicate, true);
  assert.deepEqual(result.item, item);
  assert.equal(await library.addWebCover(item.id, Buffer.concat([image, Buffer.of(1)])), false);
  assert.deepEqual(await library.list(), before);
  assert.deepEqual(await readFile(library.bodyPath(item.id)), version);
  const reopened = createLibrary(root);
  assert.equal(await reopened.cover(item.id), 'data:image/jpeg;base64,' + image.toString('base64'));
  const next = await library.addArticle({ ...article, text: text + '晚安', webCover: image });
  assert.equal(await reopened.cover(next.item.id), await reopened.cover(item.id));
  assert.deepEqual(Object.keys((await library.text(next.item.id)).body).sort(), ['html', 'text']);
});

test('084 AC-2 非网页、伪文件、符号链接和超限文件不能充当封面', async (t) => {
  const root = await fixture(t);
  const library = createLibrary(root);
  const path = join(root, 'other.txt');
  await writeFile(path, text);
  await assert.rejects(library.addWebCover((await library.addFile(path)).item.id, image), /版本不匹配/);
  const { item } = await library.addArticle(article);
  for (const data of [
    'https://example.org',
    Buffer.from('<svg>'),
    Buffer.concat([image, Buffer.alloc(1048576)]),
  ]) {
    assert.equal(await library.addWebCover(item.id, data), false);
    assert.equal(await library.cover(item.id), null);
  }
  const target = join(root, 'asset');
  await writeFile(target, image);
  await symlink(target, join(root, 'documents', item.id, 'web-cover'));
  assert.equal(await library.addWebCover(item.id, image), false);
  assert.equal(await library.cover(item.id), null);
});
