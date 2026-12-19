import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { indexSpread, spreadMetrics, spreadStart, spreadTable } from '../src/renderer/spread-position.js';

test('双页以真实可用空间为准，保留字号和手动单页偏好', () => {
  for (const width of [640, 812, 848, 849, 850, 900, 1140, 1440, 2360]) {
    const metrics = spreadMetrics(width, 20, true);
    // 每页至少留出 19 个字号的宽度，两边页外空白各占约 5.2%。
    assert.equal(metrics.columns, width >= 849 ? 2 : 1);
    assert.equal(metrics.step * metrics.columns, metrics.width);
    assert.ok(metrics.width <= width);
    assert.equal(spreadMetrics(width, 20, false).columns, 1);
  }
  assert.equal(spreadMetrics(910, 26, true).columns, 1);
  assert.equal(spreadMetrics(1140, 26, true).columns, 2);
});

test('单双页前后翻动不越界，奇数末页不增加空白幅', () => {
  for (const pages of [1, 2, 5, 6]) {
    for (const columns of [1, 2]) {
      const last = (Math.ceil(pages / columns) - 1) * columns;
      assert.equal(spreadStart(-1, pages, columns), 0);
      assert.equal(spreadStart(pages + 1, pages, columns), last);
      for (let i = 0; i < pages; i++) {
        const first = spreadStart(i, pages, columns);
        assert.ok(first <= i && first + columns > i);
        assert.equal(first % columns, 0);
      }
    }
  }
});

test('分页保留原文 UTF-16 偏移，空白、图像和嵌套强调不破坏定位', () => {
  const { window } = new JSDOM('<body><p>\n\n林🌿</p><img><img hidden><p> <em>微风</em>  </p></body>');
  const { document, Range } = window;
  const { body } = document;
  const text = body.textContent;
  const image = body.querySelector('img');
  image.getBoundingClientRect = () => ({ left: 6 });
  Range.prototype.getClientRects = function () {
    const base = this.startContainer.parentElement.tagName === 'EM' ? 8 : 1;
    return [{ left: base + this.startOffset }];
  };
  const index = indexSpread(body);
  assert.equal(index.length, text.length + 1);
  assert.equal(index.offsetOf(body.firstChild), 3);
  assert.equal(index.offsetOf(image), 6);
  assert.equal(index.offsetOf(body.lastChild), 8);
  const range = document.createRange();
  range.setStart(body.querySelector('em').firstChild, 1);
  assert.equal(index.offsetOf(range), 9);
  assert.equal(
    index.firstWhere((rect) => rect.left >= 6),
    6,
  );
  assert.equal(
    index.firstWhere((rect) => rect.left >= 7),
    8,
  );
  assert.equal(index.locate(0), null);
  assert.equal(index.locate(1).left, 3);
  assert.equal(index.locate(6).left, 6);
  assert.equal(index.locate(index.length).left, 9);
  assert.equal(body.textContent, text);
  window.close();
});

test('长章按字符二分定位，末尾换行不占用新的阅读位置', () => {
  const { window } = new JSDOM('<body><pre></pre></body>');
  const body = window.document.body;
  body.firstChild.textContent = '字'.repeat(1000000) + '\n\n';
  let queries = 0;
  window.Range.prototype.getClientRects = function () {
    queries++;
    return [{ left: this.startOffset }];
  };
  const index = indexSpread(body);
  assert.equal(
    index.firstWhere((box) => box.left >= 870050),
    870051,
  );
  assert.ok(queries < 24);
  assert.equal(index.locate(index.length).left, 999999);
  window.close();
});

test('075 AC-1 网页首图可跨空白和链接识别，隐藏图片不占用定位', () => {
  const { window } = new JSDOM(
    '<body><article> \n<img hidden><figure><a href="#next"><img alt="跨海"></a><figcaption>岸边</figcaption></figure></article></body>',
  );
  const body = window.document.body;
  const image = body.querySelector('a img');
  const index = indexSpread(body);
  assert.equal(index.openingImage, image);
  assert.equal(index.offsetOf(body.querySelector('figure')), 3);
  assert.equal(index.offsetOf(body.querySelector('figcaption')), 4);
  body.prepend('序');
  assert.equal(indexSpread(body).openingImage, null);
  window.close();
});

test('075 AC-1 按滚动表格外框定位页码，保留单元格的原文与选区偏移', () => {
  const { window } = new JSDOM(
    '<body><article><p>前</p><table><tr><td>甲</td><td><table><tr><td>乙丙</td></tr></table></td></tr></table><p>后</p></article></body>',
  );
  const { document, Range } = window;
  const article = document.querySelector('article');
  const table = article.querySelector('table');
  table.getBoundingClientRect = () => ({ left: 500 });
  Range.prototype.getClientRects = function () {
    const left = { 前: 0, 甲: 500, 乙丙: 1600, 后: 1000 };
    return [{ left: left[this.startContainer.data] }];
  };
  const range = document.createRange();
  range.setStart(article.querySelector('table table td').firstChild, 1);
  range.setEnd(range.startContainer, 2);
  const index = indexSpread(article);
  // 首次从旧竖向布局迁移时仍能测到单元格原坐标。
  assert.equal(index.locate(4).left, 1600);
  document.body.className = 'spread-flow';
  assert.equal(spreadTable(range), table);
  assert.equal(index.offsetOf(range), 4);
  assert.equal(index.locate(4).left, 500);
  assert.equal(
    index.firstWhere((box) => box.left >= 1000),
    5,
  );
  assert.equal(range.toString(), '丙');
  assert.equal(article.textContent, '前甲乙丙后');
  window.close();
});
