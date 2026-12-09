import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import '../src/shared/article-dom.js';

function article(html) {
  return new JSDOM('<article>' + html + '</article>').window.document.querySelector('article');
}

test('网页选段跨越行内格式，含 emoji 的字符位置可跨端还原', () => {
  const root = article('<p>📚先读<strong>第二段</strong>，再提问。</p>');
  const range = root.ownerDocument.createRange();
  range.setStart(root.querySelector('strong').firstChild, 0);
  range.setEnd(root.querySelector('p').lastChild, 2);
  const ref = ReadingArticle.selection(root, range);
  assert.equal(ref.start, '📚先读'.length);
  assert.equal(ref.text, '第二段，再');
  const reopened = article(root.innerHTML);
  assert.equal(ReadingArticle.locate(reopened, ref).toString(), ref.text);
});

test('网页旧位置失效时按选段上下文还原，重复且无法区分的引用保持未定位', () => {
  const root = article('<p>甲：石桥。晴天。</p><p>乙：石<strong>桥</strong>。雨天。</p>');
  const ref = {text:'石桥。', start:80, end:83, sourcePrefix:'乙：', sourceSuffix:'雨天。'};
  const found = ReadingArticle.locate(root, ref);
  assert.equal(found.startContainer.parentNode, root.lastElementChild);
  assert.equal(ReadingArticle.locate(root,{text:'石桥。'}), null);
});

test('检索摘录的规范化字符和空白映射到原网页字符', () => {
  const root = article('<p>全角：<em>ＡＩ</em>\n  助手</p>');
  assert.equal(ReadingArticle.locate(root,{text:'AI 助手'}).toString(), 'ＡＩ\n  助手');
});
