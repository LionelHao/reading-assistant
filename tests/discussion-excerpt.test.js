import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createDiscussionExcerpt } from '../src/renderer/discussion-excerpt.js';

test('069 AC-3 全文不显示摘录，跨页切换和流式接收不会混用原话或丢失阅读状态', async (t) => {
  const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(html);
  const { document } = window;
  Object.assign(globalThis, { window, document });
  t.after(() => {
    window.close();
    delete globalThis.document;
    delete globalThis.window;
  });
  const find = (id) => document.getElementById(id);
  const origin = find('discussion-origin');
  let navigations = 0;
  origin.onclick = () => navigations++;
  const dialog = find('excerpt-dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
    dialog.dispatchEvent(new window.Event('close'));
  };
  const show = createDiscussionExcerpt((id) => ({ title: id, byline: '周青禾' }), origin);
  show({ document: '山居十二月', anchor: { scope: 'document' } });
  assert.equal(find('excerpt-preview').hidden, true);

  const session = { document: '山居十二月', anchor: { page: 3, text: '雨🌧\n<em>声</em>' } };
  show(session);
  assert.equal(find('excerpt-preview').hidden, false);
  assert.equal(find('excerpt-length').textContent, '第 3 页 · 12 字');
  assert.equal(find('view-excerpt').textContent, '放大阅读');
  find('view-excerpt').click();
  assert.ok(dialog.open);
  assert.equal(find('excerpt-book').textContent, session.document);
  assert.match(find('excerpt-credit').textContent, /周青禾/);
  const quote = find('excerpt-body');
  assert.equal(quote.textContent, session.anchor.text);
  assert.equal(quote.childElementCount, 0);
  for (let i = 0; i < 10; i++) find('excerpt-larger').click();
  assert.equal(find('excerpt-sheet').style.fontSize, '32px');
  assert.equal(find('excerpt-larger').disabled, true);
  const node = quote.firstChild;
  find('excerpt-sheet').scrollTop = 51;
  show({ ...structuredClone(session), turns: [{ state: 'streaming' }] });
  assert.equal(dialog.open, true);
  assert.equal(quote.firstChild, node);
  assert.equal(find('excerpt-sheet').scrollTop, 51);
  for (let i = 0; i < 10; i++) find('excerpt-smaller').click();
  assert.equal(find('excerpt-sheet').style.fontSize, '18px');
  assert.equal(find('excerpt-smaller').disabled, true);
  show({ ...session, anchor: { ...session.anchor, page: 4 } });
  assert.equal(dialog.open, false);
  assert.equal(quote.textContent, '');
  assert.equal(navigations, 0);
  find('view-excerpt').click();
  assert.match(find('excerpt-credit').textContent, /第 4 页/);
  find('excerpt-origin').click();
  assert.equal(dialog.open, false);
  assert.equal(navigations, 1);
  const pair = {
    page: 3,
    text: '一场雨\n落在河面。',
    pdfRanges: [{ page: 3, start: 18, end: 21 }, { page: 4, start: 0, end: 5 }],
  };
  show({ ...session, anchor: pair });
  assert.equal(find('excerpt-length').textContent, '第 3–4 页 · 8 字');
  find('view-excerpt').click();
  assert.match(find('excerpt-credit').textContent, /第 3–4 页/);
  assert.equal(quote.textContent, pair.text);
  show({ ...session, anchor: { page: 3, text: pair.text } });
  assert.equal(dialog.open, false);
  assert.equal(find('excerpt-length').textContent, '第 3 页 · 8 字');
  show(null);
  assert.equal(find('excerpt-preview').hidden, true);
  assert.equal(find('discussion-anchor').textContent, '');
});
