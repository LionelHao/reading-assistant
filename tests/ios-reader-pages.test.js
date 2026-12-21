import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const scripts = ['../src/shared/article-dom.js', '../ios/ReadingAssistant/reader-pages.js']
  .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'))
  .join('\n');

// jsdom has no typesetter. Supply glyph rectangles only, leaving the production
// DOM, column indexing, selection handling and WebKit message contract intact.
function reader(t, content = '') {
  const { window } = new JSDOM(
    '<div id="spread"><main id="flow"><header><h1>标题</h1></header><article id="saved-article">' +
      content +
      '</article></main><div id="folios"></div></div>',
    { runScripts: 'outside-only', pretendToBeVisual: true },
  );
  t.after(() => window.close());
  const { document } = window;
  const article = document.querySelector('article');
  const flow = document.querySelector('#flow');
  const paper = document.querySelector('#spread');
  const messages = [];
  window.webkit = { messageHandlers: { readingPage: { postMessage: (message) => messages.push(message) } } };
  window.Highlight = class extends Set {
    constructor(...ranges) {
      super(ranges);
    }
  };
  window.CSS = { highlights: new Map() };
  Object.defineProperties(paper, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  window.Element.prototype.getAnimations = () => [];
  window.Range.prototype.getClientRects = function () {
    const prefix = document.createRange();
    prefix.selectNodeContents(article);
    prefix.setEnd(this.startContainer, this.startOffset);
    const offset = prefix.toString().length;
    const length = parseFloat(flow.style.fontSize) < 22 ? 10 : 6;
    assert.equal(flow.style.columnWidth, flow.style.width);
    const step = parseFloat(flow.style.columnWidth) + parseFloat(flow.style.columnGap);
    const left = Math.floor(offset / length) * step + 20 + (offset % length) * 15;
    const glyph = { left, right: left + 15, top: 20, bottom: 40, width: 15 };
    // WebKit may include a zero-width rect from the end of the previous column.
    return offset && !(offset % length) ? [{ left: left - 35, width: 0 }, glyph] : [glyph];
  };
  window.eval(scripts);
  const select = (from, to, node = article.firstChild) => {
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, to);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    document.dispatchEvent(new window.Event('selectionchange'));
  };
  const pointer = (type, clientX, clientY = 30) =>
    paper.dispatchEvent(
      Object.assign(new window.MouseEvent(type, { clientX, clientY }), { isPrimary: true }),
    );
  const update = window.ReadingPages.update;
  const last = (action) => messages.findLast((entry) => entry.action === action);
  return { article, update, select, last, pointer, highlights: window.CSS.highlights };
}

const config = { font: 19, columns: 1, offset: 0, motion: 'none' };
const source = '0123456789'.repeat(5) + '尾页';

test('087 AC-3 TXT 原文保留 CRLF 和 UTF-16 位置，重排、滑动和点边翻页都对齐左页', (t) => {
  const { article, update, last, pointer } = reader(t);
  const sections = ['📚\r\n<img>', source];
  update({ ...config, sections, offset: 31 });
  assert.equal(article.textContent, sections.join(''));
  assert.equal(article.querySelector('img'), null);
  assert.deepEqual([...last('layout').starts], [0, 10, 20, 30, 40, 50, 60]);
  assert.equal(last('layout').page, 3);
  assert.equal(last('layout').anchor, 31);
  update({ font: 23, columns: 2 });
  assert.equal(last('layout').page, 4);
  assert.equal(last('layout').anchor, 31);
  assert.equal(last('layout').labels[4], article.textContent.slice(24, 30));
  pointer('click', 799);
  assert.equal(last('turn').page, 6);
  assert.equal(last('turn').anchor, 36);
  pointer('pointerdown', 600);
  pointer('pointerup', 565);
  assert.equal(last('turn').page, 6);
  pointer('pointerdown', 600);
  pointer('pointerup', 200);
  assert.equal(last('turn').page, 8);
  update({ page: 1000 });
  assert.equal(last('turn').page, 10);
  update({ page: -2 });
  assert.equal(last('turn').page, 0);
});

test('087 AC-4 只在页尾允许续选，等待用户指定下一页终点，取消回到起始页', (t) => {
  const { update, select, last, highlights } = reader(t);
  update({ ...config, sections: [source] });
  select(5, 9);
  assert.equal(last('select').canExtend, false);
  select(6, 10);
  assert.equal(last('select').canExtend, true);
  update({ extend: true });
  assert.equal(last('turn').page, 1);
  assert.equal(last('select').text, undefined);
  update({ page: 4 });
  assert.equal(last('turn').page, 1);
  select(19, 21);
  assert.equal(last('select').text, undefined);
  update({ cancel: true });
  assert.equal(last('turn').page, 0);
  assert.equal(last('turn').anchor, 6);
  assert.equal(highlights.has('continuation'), false);
  select(6, 10);
  update({ extend: true });
  select(12, 15);
  assert.equal(last('select').text, source.slice(6, 15));
  assert.equal(last('select').canExtend, false);
  assert.equal(last('select').start, 6);
  assert.equal(last('select').end, 15);
  update({ cancel: true, jump: { text: source.slice(6, 15), start: 6 } });
  assert.equal(last('turn').page, 0);
  assert.equal(last('select').text, undefined);
});

test('087 AC-4 图文保留行内格式，按上下文恢复重复引文，黄标优先于页边翻页', (t) => {
  const { article, update, last, pointer, highlights } = reader(
    t,
    '<h2>标题</h2><p>甲石桥。晴天里的海。</p><p>乙石<b>桥</b>。雨天。</p>',
  );
  const ref = { text: '石桥。', start: 90, sourcePrefix: '乙', sourceSuffix: '雨天。' };
  update({ ...config, marks: [ref], jump: ref });
  assert.equal(article.textContent, '甲石桥。晴天里的海。乙石桥。雨天。');
  assert.equal(article.querySelector('b').textContent, '桥');
  assert.equal(last('turn').page, 1);
  assert.equal(last('turn').anchor, 11);
  assert.equal([...highlights.get('reading-source')][0].toString(), ref.text);
  update({ jump: { text: '石桥。' } });
  assert.ok(last('missing'));
  update({ marks: [{ text: '石桥。', start: 1 }], page: 0 });
  pointer('click', 40);
  assert.equal(last('open').index, 0);
  assert.equal(last('turn').page, 0);
});
