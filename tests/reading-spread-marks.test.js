import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createReadingMarks } from '../src/renderer/reading-marks.js';

function fixture(t, personal = {}) {
  const { window } = new JSDOM(`<main tabindex="0"><article class="source-pdf">
    <section class="pdf-page" data-page="3"><canvas></canvas><div class="textLayer"><span class="markedContent"><span>左🌙</span><span>同一句</span></span><span>甲</span></div></section>
    <section class="pdf-page" data-page="4"><canvas></canvas><div class="textLayer"><span>右🌙</span>\n<span>同一句</span>\n<span>乙</span></div></section>
  </article><aside></aside></main>`);
  const { document, NodeFilter } = window;
  const frames = new Set();
  const highlights = new Map();
  const bindings = {
    window,
    document,
    NodeFilter,
    CSS: { highlights },
    Highlight: class extends Set {
      constructor(...ranges) {
        super(ranges);
      }
    },
    ResizeObserver: class {
      observe() {}
    },
    requestAnimationFrame: (draw) => {
      frames.add(draw);
      return draw;
    },
    cancelAnimationFrame: (draw) => frames.delete(draw),
  };
  for (const [name, value] of Object.entries(bindings)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, name, saved);
      else delete globalThis[name];
    });
  }
  t.after(() => window.close());
  const pane = document.querySelector('main');
  const body = document.querySelector('article');
  const layer = document.querySelector('aside');
  const left = body.querySelector('.markedContent span:last-child').firstChild;
  const right = body.querySelector('[data-page="4"] span:nth-child(2)').firstChild;
  function rect(x, y, width, height) {
    return { left: x, right: x + width, width, top: y, bottom: y + height, height };
  }
  Object.defineProperties(pane, {
    clientWidth: { value: 640, configurable: true },
    clientHeight: { value: 350, configurable: true },
  });
  pane.getBoundingClientRect = () => rect(0, 0, 640, 350);
  window.Range.prototype.getClientRects = function () {
    if (this.startContainer === left && this.endContainer === right) return [rect(0, 0, 640, 350)];
    const page = this.startContainer.parentElement?.closest('.pdf-page')?.dataset.page;
    return [rect(Number(page) % 2 === 0 ? 490 : 30, 40, 42, 19)];
  };
  const records = [];
  const opens = [];
  const pages = [];
  const positions = [];
  const notices = [];
  window.readingAssistant = { discussion: { list: async () => records } };
  const marks = createReadingMarks({
    body,
    pane,
    layer,
    onOpen: (ids, _button, page) => {
      opens.push(ids);
      pages.push(page);
    },
    onSelection: (value) => positions.push(value),
    onCrossPage: (message) => notices.push(message),
    ...personal,
  });
  marks.setContext('book', 3);
  function flush() {
    for (const draw of [...frames]) {
      frames.delete(draw);
      draw();
    }
  }
  function select(start, end = start) {
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, end.length);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new window.Event('selectionchange'));
    return marks.navigatorAnchor();
  }
  return {
    window,
    marks,
    left,
    right,
    select,
    flush,
    records,
    opens,
    pages,
    positions,
    notices,
    pane,
    body,
    layer,
    highlights,
    rect,
  };
}

test('075 AC-3 同一句在左右原页各自按页内 UTF-16 位置保存前后文', (t) => {
  const { marks, select, left, right, positions } = fixture(t);
  const native = select(left);
  assert.deepEqual(native, {
    text: '同一句',
    page: 3,
    start: 3,
    end: 6,
    scroll: 0,
    sourcePrefix: '左🌙',
    sourceSuffix: '甲',
  });
  const ocr = select(right);
  assert.deepEqual(ocr, {
    text: '同一句',
    page: 4,
    start: 4,
    end: 7,
    scroll: 0,
    sourcePrefix: '右🌙\n',
    sourceSuffix: '\n乙',
  });
  assert.deepEqual(positions.at(-1).anchor, ocr);
  assert.equal(marks.matches(native, ocr), false);
  assert.equal(marks.matches({ page: 4, text: ocr.text }, ocr), true);
  assert.equal(marks.preview(ocr).startContainer, right);
  marks.setContext('book', 4);
  assert.equal(marks.preview(native).startContainer, left);
  assert.equal(marks.preview({ ...native, page: 5 }), null);
  assert.equal(marks.preview({ ...native, page: null }), null);
});

test('077 AC-1 正反拖选按页序合并，松手后气泡只跟随末端文字，不落在整页画布', (t) => {
  const { window, select, marks, left, right, positions, notices, body } = fixture(t);
  assert.equal(select(left).page, 3);
  body.dispatchEvent(new window.MouseEvent('pointerdown', { button: 0 }));
  assert.equal(select(left, right), undefined);
  assert.equal(notices.length, 0);
  window.dispatchEvent(new window.Event('pointerup'));
  window.document.dispatchEvent(new window.Event('selectionchange'));
  const anchor = marks.navigatorAnchor();
  assert.deepEqual(anchor, {
    page: 3,
    text: '同一句甲\n右🌙\n同一句',
    scroll: 0,
    pdfRanges: [
      { page: 3, start: 3, end: 7 },
      { page: 4, start: 0, end: 7 },
    ],
  });
  assert.equal(positions.at(-1).line.left, 490);
  assert.equal(positions.at(-1).backward, false);
  const selection = window.getSelection();
  selection.setBaseAndExtent(right, right.length, left, 0);
  window.document.dispatchEvent(new window.Event('selectionchange'));
  assert.deepEqual(marks.navigatorAnchor(), anchor);
  assert.equal(positions.at(-1).line.left, 30);
  assert.equal(positions.at(-1).backward, true);
  assert.equal(notices.length, 0);
  assert.equal(marks.matches(anchor, { ...anchor, scroll: 650 }), true);
  assert.equal(marks.matches(anchor, { ...anchor, pdfRanges: undefined }), false);
  assert.equal(marks.matches(anchor, select(right)), false);
});

test('077 AC-1 跨过空白只保留有效单页，两侧都是空白则隐藏操作', (t) => {
  const { window, marks, left, right, positions, notices, body } = fixture(t);
  const last = body.querySelector('[data-page="3"] .textLayer').lastChild.firstChild;
  const first = body.querySelector('[data-page="4"] .textLayer').firstChild.firstChild;
  last.data = '甲  ';
  first.data = '  右🌙';
  marks.setContext('book', 3);
  function between(from, start, to, end) {
    window.getSelection().setBaseAndExtent(from, start, to, end);
    window.document.dispatchEvent(new window.Event('selectionchange'));
    return marks.navigatorAnchor();
  }
  assert.deepEqual(between(left, 1, first, 2), {
    text: '一句甲',
    page: 3,
    start: 4,
    end: 7,
    scroll: 0,
    sourcePrefix: '左🌙同',
    sourceSuffix: '  ',
  });
  assert.deepEqual(between(last, 1, right, 2), {
    text: '右🌙\n同一',
    page: 4,
    start: 2,
    end: 8,
    scroll: 0,
    sourcePrefix: '  ',
    sourceSuffix: '句\n乙',
  });
  assert.equal(between(last, 1, first, 2), undefined);
  assert.equal(positions.at(-1), null);
  assert.equal(notices.length, 0);
});

test('077 AC-1 超长跨页选区整段拒绝，松手后只提示一次，保留页内选择能力', (t) => {
  const { window, select, marks, left, right, positions, notices, body } = fixture(t);
  left.data = '字'.repeat(3991);
  marks.setContext('book', 3);
  assert.equal(select(left, right).text.length, 4000);
  left.data += '字';
  marks.setContext('book', 3);
  body.dispatchEvent(new window.MouseEvent('pointerdown', { button: 0 }));
  assert.equal(select(left, right), undefined);
  assert.equal(notices.length, 0);
  window.dispatchEvent(new window.Event('pointerup'));
  window.document.dispatchEvent(new window.Event('selectionchange'));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /4000/);
  assert.equal(positions.at(-1), null);
  assert.equal(marks.navigatorAnchor(), undefined);
  assert.equal(select(right).page, 4);
});

test('077 AC-2 双页高亮属于同一条讨论，预览、引用和单页回跳按可见原页定位', async (t) => {
  const { window, select, marks, left, right, records, opens, pages, highlights, flush, pane, body, layer } =
    fixture(t);
  const anchor = select(left, right);
  const pieces = (name) => [...highlights.get(name)].map((range) => range.toString());
  const expected = ['同一句甲', '右🌙\n同一句'];
  window.getSelection().removeAllRanges();
  marks.preview(anchor);
  assert.deepEqual(pieces('reading-preview'), expected);
  records.push({ id: 'both', turns: 0, anchor: { ...anchor, highlighted: true } });
  await marks.refresh('book');
  flush();
  assert.deepEqual(pieces('reading-discussion'), expected);
  assert.equal(marks.reveal(anchor), true);
  assert.deepEqual(pieces('reading-citation'), expected);
  for (const clientX of [45, 502]) {
    pane.dispatchEvent(new window.MouseEvent('click', { detail: 1, clientX, clientY: 45 }));
  }
  assert.deepEqual(opens, [['both'], ['both']]);
  assert.deepEqual(pages, [3, 4]);
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const first = body.querySelector('[data-page="3"]');
  first.remove();
  marks.setContext('book', 4);
  flush();
  assert.deepEqual(pieces('reading-discussion'), [expected[1]]);
  assert.equal(marks.preview(anchor).toString(), expected[1]);
  assert.deepEqual(pieces('reading-preview'), [expected[1]]);
  assert.equal(marks.reveal({ discussionId: 'both' }), true);
  assert.equal(window.document.activeElement.dataset.page, '4');
  assert.equal(layer.childElementCount, 1);
  body.prepend(first);
  marks.setContext('book', 4);
  flush();
  assert.deepEqual(pieces('reading-discussion'), expected);
  assert.equal(marks.reveal({ discussionId: 'both' }), true);
  assert.equal(window.document.activeElement.dataset.page, '4');
  marks.setContext('book', 5, false);
  flush();
  assert.equal(layer.childElementCount, 0);
  assert.equal(highlights.has('reading-preview'), false);
  assert.equal(highlights.has('reading-citation'), false);
});

test('078 AC-3 跨屏划线仅在第 2、3 页各自命中对应片段，两边打开同一场讨论', async (t) => {
  const { window, marks, records, opens, pages, highlights, flush, pane, body, layer } = fixture(t);
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const [third, fourth] = body.querySelectorAll('.pdf-page');
  const first = third.cloneNode(true);
  const second = fourth.cloneNode(true);
  first.dataset.page = '1';
  second.dataset.page = '2';
  const tail = '同一句\n乙';
  const head = '左🌙同一句';
  const anchor = {
    page: 2,
    text: tail + '\n' + head,
    pdfRanges: [
      { page: 2, start: 4, end: 9 },
      { page: 3, start: 0, end: 6 },
    ],
    highlighted: true,
  };
  records.push({ id: 'continued', turns: 0, anchor });
  assert.equal(marks.matches(anchor, structuredClone(anchor)), true);
  await marks.refresh('book');
  function checkSpread(surfaces, page, piece, clientX) {
    body.replaceChildren(...surfaces);
    marks.setContext('book', Number(surfaces[0].dataset.page));
    flush();
    assert.deepEqual([...highlights.get('reading-discussion')].map(String), [piece]);
    assert.equal(marks.preview(anchor).toString(), piece);
    assert.equal(marks.reveal({ discussionId: 'continued' }), true);
    assert.equal(window.document.activeElement.dataset.page, String(page));
    assert.deepEqual([...new Set([...layer.children].map((node) => node.dataset.page))], [String(page)]);
    pane.dispatchEvent(new window.MouseEvent('click', { detail: 1, clientX, clientY: 45 }));
  }
  checkSpread([first, second], 2, tail, 502);
  checkSpread([third, fourth], 3, head, 45);
  checkSpread([first, second], 2, tail, 502);
  assert.deepEqual(opens, [['continued'], ['continued'], ['continued']]);
  assert.deepEqual(pages, [2, 3, 2]);
});

test('077 AC-2 错页、错文和越界的跨页标注不猜测匹配，不留下半条高亮', async (t) => {
  const { select, marks, left, right, records, highlights, flush, layer } = fixture(t);
  const anchor = select(left, right);
  const [a, b] = anchor.pdfRanges;
  for (const bad of [
    { ...anchor, pdfRanges: null },
    { ...anchor, pdfRanges: [a] },
    { ...anchor, pdfRanges: [a, null] },
    { ...anchor, pdfRanges: [a, { ...b, page: 6 }] },
    { ...anchor, pdfRanges: [a, { ...b, start: 10, end: 17 }] },
    { ...anchor, text: anchor.text.replace('右', '错') },
  ]) {
    assert.equal(marks.matches(anchor, bad), false);
    assert.equal(marks.preview(bad), null);
    records.push({ id: 'bad', turns: 1, anchor: bad });
  }
  await marks.refresh('book');
  flush();
  assert.equal(highlights.get('reading-discussion').size, 0);
  assert.equal(layer.childElementCount, 0);
});

test('075 AC-3 原生与 OCR 标记各自命中，换幅和渲染中不保留旧目标', async (t) => {
  const { window, marks, select, left, right, flush, records, opens, layer, highlights, pane } = fixture(t);
  records.push(
    { id: 'one', turns: 1, anchor: select(left) },
    { id: 'two', anchor: { ...select(right), highlighted: true } },
    { id: 'other', turns: 1, anchor: { ...select(right), page: 6 } },
  );
  window.getSelection().removeAllRanges();
  await marks.refresh('book');
  flush();
  assert.deepEqual(
    [...layer.children].map((n) => n.dataset.discussion),
    ['one', 'two'],
  );
  assert.deepEqual(
    [...highlights.get('reading-discussion')].map((r) => r.startContainer),
    [left, right],
  );
  for (const clientX of [45, 502]) {
    pane.dispatchEvent(new window.MouseEvent('click', { detail: 1, clientX, clientY: 45 }));
  }
  assert.deepEqual(opens, [['one'], ['two']]);
  marks.setContext('book', 5, false);
  flush();
  assert.equal(layer.childElementCount, 0);
  assert.equal(select(right), undefined);
  right.parentElement.closest('.pdf-page').dataset.page = '6';
  left.parentElement.closest('.pdf-page').dataset.page = '5';
  marks.setContext('book', 5);
  flush();
  assert.deepEqual(
    [...layer.children].map((n) => n.dataset.discussion),
    ['other'],
  );
  assert.equal(marks.preview(records[0].anchor), null);
});

test('075 AC-3 放大的右页引用横纵向定位，不从同幅左页误取相同文字', (t) => {
  const { marks, right, pane, highlights } = fixture(t);
  Object.defineProperties(pane, { clientWidth: { value: 300 }, clientHeight: { value: 64 } });
  const citation = { page: 4, sourceStart: 100, text: '同 一句' };
  assert.equal(marks.reveal(citation), true);
  assert.equal([...highlights.get('reading-citation')][0].startContainer, right);
  assert.equal(pane.scrollLeft, 361);
  assert.equal(pane.scrollTop, 8);
  assert.equal(marks.reveal({ ...citation, text: '左🌙' }), false);
});

test('075 AC-1 网页表格中被遮挡的字不在相邻栏留下可点击标记', async (t) => {
  const { marks, body, select, records, flush, layer, positions, rect } = fixture(t);
  body.className = 'source-web';
  body.innerHTML = '<table><tr><td>一格</td></tr></table>';
  const table = body.querySelector('table');
  table.getBoundingClientRect = () => rect(0, 0, 48, 89);
  marks.setContext('web');
  const anchor = select(body.querySelector('td').firstChild);
  assert.equal(anchor.page, null);
  assert.equal(positions.at(-1).line.width, 18);
  records.push({ id: 'cell', turns: 1, anchor });
  await marks.refresh('web');
  flush();
  assert.equal(layer.firstChild.style.width, '18px');
  table.getBoundingClientRect = () => rect(100, 0, 48, 89);
  marks.reflow();
  flush();
  assert.equal(layer.childElementCount, 0);
  assert.equal(positions.at(-1), null);
});

test('096 Mac 跨行选取代码时，划线和引用仍可在移动端逐字核对', (t) => {
  const { window, body, marks, select, highlights } = fixture(t);
  body.className = 'source-epub';
  body.replaceChildren('前文📚');
  const code = globalThis.ReadingArticle.appendCode(body, '\n\nif ok:', { continued: false, gaps: [] });
  globalThis.ReadingArticle.appendCode(body, '\n\nreturn 1', {
    continued: true,
    gaps: [{ at: 0, space: '    ' }],
  });
  marks.setContext('epub');
  // Native selection skips hidden separators and CSS-generated indentation.
  t.mock.method(window.getSelection(), 'toString', () => 'if ok:return 1');
  const anchor = select(code.firstChild.childNodes[1], code.firstChild.lastChild);
  assert.equal(anchor.text, 'if ok:\n\nreturn 1');
  assert.equal(anchor.start, 6);
  assert.equal(anchor.text, body.textContent.slice(anchor.start, anchor.end));
  marks.preview(anchor);
  assert.equal([...highlights.get('reading-preview')][0].toString(), anchor.text);
});

test('101 AC-1/2 Mac 在正文松手自动保存多段，原位显示色标，点线才展开，失效后不误定位', (t) => {
  const saved = [];
  const opened = [];
  const {window, pane, marks, layer, flush, left, right, select, positions} = fixture(t, {
    onSave: parts => saved.push({id:'personal',sourceId:'book',parts,hex:'#76BF9E'}),
    getPersonal: () => saved,
    onPersonal: (ids, from, page) => opened.push([ids, from.dataset.highlight, page]),
  });
  const event = type => new window.MouseEvent(type, {button:0,bubbles:true,detail:1,clientX:45,clientY:45});
  left.parentElement.dispatchEvent(event('pointerdown'));
  select(left, right);
  assert.equal(saved.length, 0);
  window.dispatchEvent(event('pointerup'));
  assert.deepEqual(saved[0].parts, [
    {page:3, start:3, end:7, text:'同一句甲'},
    {page:4, start:0, end:7, text:'右🌙\n同一句'},
  ]);
  assert.equal(window.getSelection().isCollapsed, true);
  assert.equal(positions.filter(Boolean).length, 0);
  marks.reflow();
  flush();
  assert.equal(layer.querySelectorAll('[data-discussion]').length, 0);
  assert.equal(layer.firstElementChild.style.getPropertyValue('--reading-color'),'#76BF9E');
  assert.deepEqual([...new Set([...layer.children].map(n=>n.dataset.page))], ['3','4']);
  pane.dispatchEvent(event('click'));
  assert.equal(opened.length,0);
  pane.dispatchEvent(event('pointerdown'));
  pane.dispatchEvent(event('click'));
  assert.deepEqual(opened, [[['personal'],'personal',3]]);
  saved[0].parts[0].text = '同一句乙';
  marks.reflow();
  flush();
  assert.equal(layer.childElementCount, 0);
  assert.equal(marks.revealPersonal(saved[0]), false);
  left.parentElement.dispatchEvent(event('pointerdown'));
  select(left,right);
  window.dispatchEvent(event('pointercancel'));
  assert.equal(saved.length, 1);
});

test('101 AC-1 双击扩到句界，长选区保留全文，不套用旧讨论的 4000 字限制', (t) => {
  const saved = [];
  const {window, marks, body, select} = fixture(t, {onSave:parts=>saved.push(parts)});
  const n = window.document.createTextNode('之前。今天有风吗？明天。' + '甲'.repeat(4100));
  body.replaceChildren(n);
  marks.setContext('flow');
  body.dispatchEvent(new window.MouseEvent('pointerdown'));
  body.dispatchEvent(new window.MouseEvent('mousedown', {detail:2}));
  window.getSelection().setBaseAndExtent(n,3,n,5);
  window.dispatchEvent(new window.MouseEvent('pointerup'));
  assert.deepEqual(saved[0], [{page:null,start:3,end:9,text:'今天有风吗？'}]);
  body.dispatchEvent(new window.MouseEvent('pointerdown'));
  select(n);
  window.dispatchEvent(new window.MouseEvent('pointerup'));
  assert.equal(saved[1][0].text,n.data);
});
