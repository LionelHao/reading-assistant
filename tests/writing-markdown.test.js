import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { manuscriptRange, manuscriptSelection, renderManuscript } from '../src/renderer/writing/markdown.js';

function page(body) {
  const { document } = new JSDOM('<article></article><aside>面板</aside>').window;
  const element = document.querySelector('article');
  renderManuscript(element, body);
  function select(node, start = 0, last = node, end = last.length ?? last.childNodes.length) {
    const selection = document.getSelection();
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(last, end);
    selection.removeAllRanges();
    selection.addRange(range);
    return manuscriptSelection(element);
  }
  return { document, element, select };
}

test('064 AC-1 标题、强调、列表和引用可预览，HTML、外链和远程图片不产生可交互元素', () => {
  const body =
    '## 题记\n\n> **正文**\n\n1. *段落*\n2. 删除 ~~旧句~~\n\n' +
    '<script>window.test = 1</script> <button>点击</button>\n\n' +
    '![图注](https://example.invalid/image) [参考](https://example.invalid) <https://example.invalid>';
  const { element } = page(body);
  assert.equal(element.querySelector('h2').textContent, '题记');
  assert.equal(element.querySelector('blockquote strong').textContent, '正文');
  assert.equal(element.querySelector('li em').textContent, '段落');
  assert.equal(element.querySelector('li s').textContent, '旧句');
  assert.equal(element.querySelector('script, button, a, img, [src], [href]'), null);
  assert.match(element.textContent, /<script>window.test = 1<\/script>/u);
  assert.match(element.textContent, /图注 参考 https:\/\/example.invalid/u);
});

test('064 AC-1 同一段多次出现的词、不同段的重复句按实际文字节点定位 UTF-16 原文', () => {
  const body = '# 前言\r\n\r\n🌊 重复，**重复**，重复。\r\n\r\n🌊 重复，**重复**，重复。';
  const { element, select } = page(body);
  const paragraph = element.querySelectorAll('p')[1];
  const last = paragraph.lastChild;
  const start = body.lastIndexOf('重复');
  const anchor = select(last, 1, last, 3);
  assert.deepEqual(anchor, { start, end: start + 2, text: '重复', exact: true });
  const range = manuscriptRange(element, anchor);
  assert.equal(range.startContainer, last);
  assert.equal(range.startOffset, 1);
  assert.equal(range.toString(), '重复');
  const bold = select(paragraph.querySelector('strong'));
  assert.equal(bold.exact, true);
  assert.equal(bold.start, body.lastIndexOf('**重复**') + 2);
  const wave = select(paragraph.firstChild, 0, paragraph.firstChild, 2);
  assert.equal(wave.start, body.lastIndexOf('🌊'));
  assert.equal(wave.end, wave.start + 2);
  assert.equal(wave.exact, true);
  assert.equal(select(paragraph.firstChild, 0, paragraph.firstChild, 1).exact, false);
});

test('064 AC-1 软换行、列表和引用只取相应源码行中的文字', () => {
  const body = '1. 相同\n2. 相同\n\n> 相同\r\n> 新行 *强调*。';
  const { element, select } = page(body);
  const second = select(element.querySelectorAll('li')[1]);
  assert.equal(second.exact, true);
  assert.equal(second.start, body.indexOf('2. 相同') + 3);
  const quoted = select(element.querySelector('blockquote em'));
  assert.equal(quoted.exact, true);
  assert.equal(quoted.start, body.indexOf('强调'));
  assert.equal(body.slice(quoted.start, quoted.end), '强调');
});

test('064 AC-1 跨结构、实体、转义及隐藏链接目标均仅供讨论，禁止误配同名文字', () => {
  const body =
    '开头 **粗体** 结尾\n\n&amp; 同名 &\n\n\\*星号\\*\n\n[同名](https://example.invalid/同名) 同名';
  const { element, select } = page(body);
  const paragraphs = element.querySelectorAll('p');
  for (const paragraph of paragraphs) {
    const anchor = select(paragraph);
    assert.equal(anchor.exact, false);
    assert.ok(anchor.text.trim());
    assert.ok(anchor.start >= 0 && anchor.start < anchor.end && anchor.end <= body.length);
    assert.equal(manuscriptRange(element, anchor), null);
  }
  assert.equal(select(element.querySelector('span')).exact, false);
  assert.equal(select(paragraphs[0].firstChild, 1, paragraphs[1].firstChild, 1).exact, false);
});

test('064 AC-1 空选区、跨面板和脱离文档安全返回，失效位置不能复原高亮', () => {
  const { element, document, select } = page('原来段落');
  assert.equal(manuscriptSelection(element), null);
  const text = element.querySelector('p').firstChild;
  assert.equal(select(text, 1, text, 1), null);
  assert.equal(select(text, 2, document.querySelector('aside').firstChild, 1), null);
  const anchor = select(text);
  assert.equal(manuscriptRange(element, { ...anchor, text: '不同' }), null);
  text.data = '窗口已改动';
  assert.equal(manuscriptRange(element, anchor), null);
  renderManuscript(element, '其他段落');
  assert.equal(manuscriptRange(element, anchor), null);
  element.remove();
  assert.equal(manuscriptSelection(element), null);
});
