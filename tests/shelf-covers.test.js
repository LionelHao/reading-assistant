import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import covers from '../src/renderer/assets/covers/covers.json' with { type: 'json' };
import { assignCovers } from '../src/renderer/book-covers.js';

test('069 AC-1 36 张矢量底图均在本机，无外链、文字和脚本', async () => {
  assert.equal(covers.templates.length, 36);
  const sources = new Set();
  for (const [i, t] of covers.templates.entries()) {
    assert.equal(t.file, `cover-${String(i + 1).padStart(2, '0')}.svg`);
    const src = await readFile(new URL(`../src/renderer/assets/covers/${t.file}`, import.meta.url), 'utf8');
    assert.match(src, /viewBox="0 0 200 257"/);
    assert.doesNotMatch(src, /<(?:text|script|foreignObject|image)\b|\bhref\s*=|url\((?!#)/i);
    assert.match(t.foreground, /^#[a-f0-9]{6}$/i);
    sources.add(src);
  }
  assert.equal(sources.size, 36);
});

test('069 AC-1 先用未分配的底图，重排、同名与增量导入不改旧图', () => {
  const items = Array.from({ length: 72 }, (_, i) =>
    Object.freeze({
      id: i.toString(16).padStart(64, '0'),
      title: '同一本书',
      importedAt: new Date(i * 1000).toISOString(),
    }),
  );
  const originals = items.slice(0, 36);
  const first = assignCovers(originals);
  assert.equal(new Set(first.values()).size, 36);
  assert.deepEqual(assignCovers(originals.toReversed()), first);
  const all = assignCovers(items.toReversed(), first);
  for (const [id, n] of first) assert.equal(all.get(id), n);
  assert.deepEqual(assignCovers(items), all);
  for (const n of first.values()) {
    assert.equal([...all.values()].filter((i) => i === n).length, 2);
  }
  const oldImport = { id: 'extra', title: '从其他设备传来的早期资料' };
  const merged = assignCovers([oldImport, ...originals], first);
  for (const [id, n] of first) assert.equal(merged.get(id), n);
  const next = assignCovers(items.slice(1, 37), first);
  assert.equal(next.size, 36);
  assert.equal(next.get(items[36].id), first.get(items[0].id));
});

test('069 AC-1 书架显示署名与匹配配色，长名保留标签，筛选及标星不换图', async (t) => {
  const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(html);
  globalThis.window = window;
  globalThis.document = window.document;
  t.after(() => {
    window.close();
    delete globalThis.window;
    delete globalThis.document;
  });
  window.readingAssistant = { library: {} };
  const { createShelfHome } = await import('../src/renderer/shelf-home.js');
  const shelf = createShelfHome({});
  const first = { id: 'a', kind: 'epub', title: '长书名'.repeat(20), byline: '林知遥' };
  const other = { id: 'b', kind: 'web', title: '<img src=x>' };
  const state = { items: [first, other], starred: [], locations: { a: { progress: 30 } } };
  shelf.setState(state);
  const $ = (selector) => document.querySelector(selector);
  const cover = () => $('[data-book="a"] .book-cover');
  const art = cover().style.backgroundImage;
  const style = covers.templates.find((t) => art.includes(t.file));
  assert.equal(cover().querySelector('svg').getAttribute('fill'), style.foreground);
  const lines = cover().querySelectorAll('text');
  assert.equal(lines.length, 3);
  assert.ok(lines[1].textContent.endsWith('…'));
  assert.equal(lines[2].textContent, first.byline);
  assert.equal($('[data-book="a"] .book-title').textContent, first.title);
  assert.equal($('[data-book="a"] .book-progress span').style.width, '30%');
  assert.equal($('[data-book="b"] img'), null);
  assert.equal($('[data-book="b"] .book-cover svg').textContent, other.title);
  shelf.setState({ ...state, items: [other, first], starred: ['a'] });
  $('[data-filter="starred"]').click();
  assert.equal($('[data-book="b"]'), null);
  assert.ok(cover().querySelector('.book-star[aria-label="已标星"]'));
  assert.equal(cover().style.backgroundImage, art);
  $('[data-filter="all"]').click();
  $('#shelf-search').value = first.byline;
  $('#shelf-search').dispatchEvent(new window.Event('input'));
  assert.equal($('[data-book="b"]'), null);
  assert.equal(cover().style.backgroundImage, art);
});
