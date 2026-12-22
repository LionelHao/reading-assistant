import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { bindReadingEdge, selectedPages } from '../src/renderer/reading-edge.js';
import { pdfBookOffsets } from '../src/renderer/reading-marks.js';

test('101 AC-2 多页 PDF 正反拖、缩短和扫描空白页都按实际范围处理', () => {
  const texts = new Map([
    [1, '手表 不见了'],
    [2, ' 海边\n 23\n'],
    [3, '一封信'],
    [4, '她没拆开'],
  ]);
  const a = { page: 1, offset: 3 };
  const b = { page: 4, offset: 3 };
  const result = [
    { page: 1, start: 3, end: 6, text: '不见了' },
    { page: 2, start: 1, end: 7, text: '海边\n 23' },
    { page: 3, start: 0, end: 3, text: '一封信' },
    { page: 4, start: 0, end: 3, text: '她没拆' },
  ];
  assert.deepEqual(selectedPages(texts, a, b), result);
  assert.deepEqual(selectedPages(texts, b, a), result);
  assert.deepEqual(selectedPages(texts, a, { page: 2, offset: 3 }), [
    result[0],
    { page: 2, start: 1, end: 3, text: '海边' },
  ]);
  texts.set(3, '\n');
  assert.equal(selectedPages(texts, a, b), null);
});

test('101 AC-2 原生 PDF 以含换行的原页文字保存并可逆映射，OCR 不重复计换行', () => {
  const body = { pages: ['\n标\n\n甲🌔\n乙\n42\n', '甲\n乙'], ocrPages: { 2: [{}] } };
  const mapping = pdfBookOffsets(body);
  const parts = [
    { page: 1, start: 1, end: 5, text: '甲🌔乙' },
    { page: 1, start: 5, end: 7, text: '42' },
    { page: 2, start: 0, end: 3, text: '甲\n乙' },
  ];
  const source = [
    { page: 1, start: 4, end: 9, text: '甲🌔\n乙' },
    { page: 1, start: 10, end: 12, text: '42' },
    parts[2],
  ];
  assert.deepEqual(parts.map(mapping.fromLayer), source);
  assert.deepEqual(mapping.toLayer({ parts: source }), { parts });
  assert.equal(mapping.toLayer({ parts: [{ ...source[0], text: '错误' }] }), null);
  assert.equal(mapping.fromLayer({ ...parts[0], text: '错误' }), null);
});

function withDocument(t, html) {
  const { window } = new JSDOM(html, { pretendToBeVisual: true });
  const errors = [];
  window.addEventListener('error', (event) => errors.push(event.message));
  Object.assign(globalThis, {
    window,
    document: window.document,
    innerHeight: 812,
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  });
  t.after(() => {
    window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.innerHeight;
    delete globalThis.cancelAnimationFrame;
    assert.deepEqual(errors, []);
  });
  return window;
}

test('101 AC-2 仅在有端点时停留 420 毫秒翻一幅，回到正文后才能再翻，Esc 取消', async (t) => {
  const win = withDocument(t, '<div><article>海里的信</article></div>');
  const body = document.querySelector('article');
  const paper = body.parentElement;
  const controller = new win.AbortController();
  paper.getBoundingClientRect = () => ({ top: 0, bottom: 640, left: 0, right: 980, width: 980 });
  document.caretPositionFromPoint = () => null;
  const turns = [];
  bindReadingEdge({
    body,
    paper,
    signal: controller.signal,
    canTurn: () => true,
    turn: async (d) => {
      turns.push(d);
      return true;
    },
    boundary: () => ({ node: body.firstChild, offset: 4 }),
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  body.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true }));
  function move(x) {
    body.dispatchEvent(
      new win.MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: 200, buttons: 1 }),
    );
  }
  move(979);
  t.mock.timers.tick(421);
  assert.deepEqual(turns, []);
  move(150);
  win.getSelection().setBaseAndExtent(body.firstChild, 0, body.firstChild, 3);
  move(978);
  t.mock.timers.tick(419);
  assert.deepEqual(turns, []);
  t.mock.timers.tick(1);
  await settle();
  move(977);
  t.mock.timers.tick(900);
  assert.deepEqual(turns, [1]);
  move(320);
  move(10);
  t.mock.timers.tick(425);
  await settle();
  assert.deepEqual(turns, [1, -1]);
  move(500);
  move(970);
  win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
  t.mock.timers.tick(450);
  assert.deepEqual(turns, [1, -1]);
  assert.equal(win.getSelection().isCollapsed, true);
  controller.abort();
});

test('101 AC-7 本机移书默认保留，仅计本书可用划线，放弃不写入，确认后传递保留选项', async (t) => {
  const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
  const win = withDocument(t, html);
  const $ = (s) => document.querySelector(s);
  const dialog = $('#delete-dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  const kept = [];
  const mark = { kind: 'book', sourceId: 'a' };
  win.readingAssistant = {
    discussion: {},
    library: {
      async remove(id, option) {
        kept.push([id, option]);
      },
    },
    highlights: {
      async read() {
        return {
          marks: [
            mark,
            { ...mark, sourceId: 'b' },
            { ...mark, retired: true },
            { ...mark, thoughtOnly: true },
          ],
        };
      },
    },
  };
  const { createShelfHome } = await import('../src/renderer/shelf-home.js?' + crypto.randomUUID());
  const home = createShelfHome({ update() {}, report() {} });
  home.show();
  home.setState({ items: [{ id: 'a', kind: 'txt', title: '海' }], locations: {}, starred: [] });
  async function open() {
    $('[data-options="a"]').click();
    $('#delete-book').click();
    assert.equal($('#confirm-delete').disabled, true);
    await settle();
    assert.match($('.keep-label').textContent, /1 条/);
    assert.equal($('.keep-highlights').checked, true);
  }
  await open();
  $('.keep-highlights').click();
  assert.match($('#delete-description').textContent, /取消三端的 1 条/);
  $('#cancel-delete').click();
  assert.equal(kept.length, 0);
  await open();
  $('#confirm-delete').click();
  await settle();
  await open();
  $('.keep-highlights').click();
  $('#confirm-delete').click();
  await settle();
  assert.deepEqual(kept, [
    ['a', { keepHighlights: true }],
    ['a', { keepHighlights: false }],
  ]);
  home.hide();
});

test('101 AC-1/3 原文预览与原书双向核对页内位置，不把摘录拼接换行计入原页', async (t) => {
  const { excerptMapping, createDiscussionExcerpt } = await import('../src/renderer/discussion-excerpt.js');
  const anchor = {
    text: '晴朗\n的夜晚',
    page: 1,
    pdfRanges: [
      { page: 1, start: 2, end: 4 },
      { page: 2, start: 0, end: 3 },
    ],
  };
  const offsets = pdfBookOffsets({ pages: ['这是\n晴朗\n30', '的夜晚。'] });
  const project = excerptMapping(anchor, offsets);
  const parts = [
    { page: 1, start: 4, end: 5, text: '朗' },
    { page: 2, start: 0, end: 2, text: '的夜' },
  ];
  assert.deepEqual(project.toSource({ start: 1, end: 5 }), parts);
  assert.deepEqual(project.toDisplay({ parts }), [
    { start: 1, end: 2, text: '朗' },
    { start: 3, end: 5, text: '的夜' },
  ]);
  assert.deepEqual(project.toDisplay({ parts: [{ page: 1, start: 1, end: 5, text: '是\n晴朗' }] }), [
    { start: 0, end: 2, text: '晴朗' },
  ]);
  assert.equal(excerptMapping({ ...anchor, text: '晴天\n的夜晚' }, offsets), undefined);
  assert.equal(excerptMapping(anchor), undefined);
  assert.equal(excerptMapping({ text: '晴朗' }), undefined);
  const win = withDocument(t, await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8'));
  const { attachSources } = await import('../src/renderer/highlights/sources.js');
  const marks = [];
  const ui = attachSources({
    current: () => ({ marks }),
    color: () => '#eee',
    async add(mark) {
      marks.push(mark);
    },
  });
  const show = createDiscussionExcerpt(
    () => ({ title: '天文札记' }),
    document.getElementById('discussion-origin'),
    () => offsets,
  );
  document.getElementById('reader-view').hidden = false;
  document.getElementById('discussion-panel').hidden = false;
  show({ document: 'book', anchor });
  const node = document.getElementById('discussion-anchor');
  node.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true }));
  win.getSelection().setBaseAndExtent(node.firstChild, 1, node.firstChild, 5);
  node.dispatchEvent(new win.MouseEvent('pointerup', { bubbles: true }));
  node.click();
  assert.equal(document.getElementById('excerpt-dialog').open, false);
  assert.deepEqual(marks, [{ kind: 'book', sourceId: 'book', title: '天文札记', parts }]);
  assert.equal(ui.locate(marks[0]), false);
  show(null);
  assert.equal(node.hasAttribute('data-highlight-source'), false);
});

test('101 AC-1/3 解读仅划已完成段落，跳转按版本和条目，不连带原页', async (t) => {
  const win = withDocument(t, await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8'));
  globalThis.Option = win.Option;
  t.after(() => {
    delete globalThis.Option;
  });
  const chapters = [
    { state: 'missing', chapter: 0, page: 1, lastPage: 2, title: '第一章', key: 'old' },
    {
      state: 'ready',
      chapter: 1,
      page: 3,
      lastPage: 4,
      title: '第二章',
      key: 'ready',
      summary: [{ text: '夜晚常晴朗。', sources: [{ page: 4, text: '这是秘密。' }] }],
      points: [{ text: '云量决定能见度', sources: [] }],
    },
  ];
  win.readingAssistant = { chapterStudy: { view: async () => ({ chapters, ready: 1, total: 2 }) } };
  const { attachSources } = await import('../src/renderer/highlights/sources.js');
  const marks = [];
  const ui = attachSources({
    current: () => ({ marks }),
    color: () => '#eee',
    async add(mark) {
      marks.push(mark);
    },
  });
  const { createChapterStudyPanel } = await import(
    '../src/renderer/chapter-study-panel.js?' + crypto.randomUUID()
  );
  const study = createChapterStudyPanel({ onVisibility() {} });
  document.getElementById('reader-view').hidden = false;
  t.after(() => study.close(false));
  await study.open('book', 1, 'ready');
  const nodes = [...document.querySelectorAll('#chapter-study-content [data-highlight-source]')];
  assert.equal(nodes.length, 2);
  const node = nodes[1];
  node.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true }));
  win.getSelection().setBaseAndExtent(node.firstChild, 1, node.firstChild, 4);
  node.dispatchEvent(new win.MouseEvent('pointerup', { bubbles: true }));
  assert.deepEqual(marks, [
    {
      kind: 'reply',
      author: '章节解读',
      title: '第二章',
      turnId: 'points:0',
      sourceId: 'chapter:book',
      version: 'ready',
      parts: [{ text: '量决定', start: 1, end: 4 }],
    },
  ]);
  assert.equal(ui.locate(marks[0]), true);
  assert.equal(ui.locate({ ...marks[0], version: 'new' }), false);
  await study.open('book', 1);
  assert.equal(ui.locate(marks[0]), false);
});
