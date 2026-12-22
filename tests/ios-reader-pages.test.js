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

test('094 AC-2 切换书心样式不重建正文，双页与单页保留同一原文和选区', (t) => {
  const { article, update, select, last, highlights } = reader(t);
  const paper = article.closest('#spread');
  update({ ...config, sections: [source], columns: 2, motion: 'slide', offset: 14 });
  assert.equal(paper.dataset.columns, '2');
  assert.equal(paper.dataset.motion, 'slide');
  const node = article.firstChild;
  select(12, 16);
  const selected = last('select');
  const layout = last('layout');
  update({ motion: 'curl', marks: [selected] });
  assert.equal(paper.dataset.motion, 'curl');
  assert.equal(last('layout'), layout);
  assert.equal(article.firstChild, node);
  assert.equal([...highlights.get('discussion-marks')][0].toString(), selected.text);
  update({ font: 23, columns: 1, motion: 'none' });
  assert.equal(paper.dataset.columns, '1');
  assert.equal(paper.dataset.motion, 'none');
  assert.equal(last('layout').anchor, 12);
  assert.equal(last('select').text, source.slice(12, 16));
  assert.equal(article.textContent, source);
});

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

test('093 EPUB 重排保留 UTF-16 位置，插图与章节使用独立节点，原文不作 HTML 解析', t => {
  const { article, update, last } = reader(t);
  const sections = ['清晨📖', '\n\n<script>示例</script>'];
  const image = 'data:image/png;base64,AA==';
  const blocks = [{end:4, heading:true}, {image:0, alt:'书页'}, {end:sections.join('').length}];
  update({...config, sections, epub:{blocks, images:[image]}});
  assert.equal(article.textContent, sections.join(''));
  assert.equal(article.querySelector('h2').textContent, sections[0]);
  assert.equal(article.querySelector('img').src, image);
  assert.equal(article.querySelector('script'), null);
  assert.equal(last('layout').starts.length, 3);
});

test('096 同一段 EPUB 代码可在单页与双页换行，选段仍按旧正文定位', t => {
  const { article, update, highlights, last } = reader(t);
  const source = '前文📚\n\nif ok:\n\nreturn 1\n\nnext()\n\n后文';
  const blocks = [
    { end: 4 },
    { end: 12, code: {continued:false, gaps:[]} },
    { end: 22, code: {continued:true, gaps:[{at:0,space:'    '}]} },
    { end: 30, code: {continued:false, gaps:[]} },
    { end: 34 },
  ];
  const ref = { start:14, end:22, text:'return 1' };
  update({...config, sections:[source], epub:{blocks, images:[]}, marks:[ref]});
  assert.equal(article.textContent,source);
  assert.equal(article.querySelectorAll('pre > code').length,2);
  assert.equal(article.querySelector('pre [data-space="\\a     "]')?.dataset.space,'\n    ');
  assert.equal(article.querySelector('p:last-child').textContent.trim(),'后文');
  const document = article.ownerDocument;
  const range = document.createRange();
  range.selectNodeContents(article.querySelector('code'));
  const selection = document.getSelection();
  selection.addRange(range);
  document.dispatchEvent(new document.defaultView.Event('selectionchange'));
  const hit = last('select');
  assert.equal(hit.text, source.slice(hit.start,hit.end));
  assert.equal(hit.text.trim(), 'if ok:\n\nreturn 1');
  const copy = new document.defaultView.Event('copy', { bubbles:true, cancelable:true });
  const clipboard = new Map();
  copy.clipboardData = { setData: (type, value) => clipboard.set(type, value) };
  article.querySelector('code').dispatchEvent(copy);
  assert.equal(clipboard.get('text/plain'), 'if ok:\n    return 1');
  assert.equal(copy.defaultPrevented,true);
  selection.removeAllRanges();
  update({ font:23, columns:2, jump:ref });
  const selected = [...highlights.get('reading-source')][0];
  assert.equal(selected.toString(), ref.text);
  assert.ok(selected.startContainer.parentElement.closest('pre'));
});

test('101 AC-1 松手保存一次，原生拖动期间不抢先落线，颜色只接受十六进制', async (t) => {
  const { update, select, last, pointer, highlights } = reader(t);
  update({ ...config, sections: [source] });
  pointer('pointerdown', 60);
  select(2, 4);
  await new Promise((done) => setTimeout(done, 370));
  assert.equal(last('save'), undefined);
  select(2, 8);
  pointer('pointerup', 95);
  await new Promise((done) => setTimeout(done, 370));
  assert.equal(last('save').text, '234567');
  update({ marks: [{ ...last('save'), color:'#F29787' }, { start:9,text:'9',color:'red;}' }] });
  assert.equal([...highlights.get('personal-F29787')][0].toString(), '234567');
  assert.equal([...highlights.get('discussion-marks')][0].toString(), '9');
  update({ marks: [] });
  assert.equal(highlights.has('personal-F29787'), false);
});

test('101 AC-2 外缘停留连续翻幅，返回正文才能再次翻页，回拖缩短成一条', async (t) => {
  const { update, select, last, pointer } = reader(t);
  update({ ...config, sections: [source] });
  pointer('pointerdown', 60);
  select(4, 8);
  const hold = async (x) => {
    pointer('pointermove', x);
    await new Promise((done) => setTimeout(done, 470));
    return last('turn').page;
  };
  assert.equal(await hold(797), 1);
  assert.equal(await hold(798), 1);
  pointer('pointermove', 100);
  assert.equal(await hold(797), 2);
  pointer('pointermove', 100);
  assert.equal(await hold(2), 1);
  assert.equal(last('save'), undefined);
  pointer('pointerup', 150);
  await new Promise((done) => setTimeout(done, 370));
  assert.equal(last('save').text, source.slice(4,20));
  assert.equal(last('save').start, 4);
});
