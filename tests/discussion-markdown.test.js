import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { renderDiscussionReply } from '../src/renderer/discussion-markdown.js';

const render = text => JSDOM.fragment(renderDiscussionReply(text));

test('段落讨论排版标题、加粗、斜体和列表，并保留引用编号', () => {
  const reply = render('## 论证\n\n1. **结论** [1]\n2. *依据*\n\n> 原文\n\n`**示例**`');
  assert.equal(reply.querySelector('h2').textContent, '论证');
  assert.equal(reply.querySelector('ol li strong').textContent, '结论');
  assert.equal(reply.querySelector('li').textContent, '结论 [1]');
  assert.equal(reply.querySelector('li em').textContent, '依据');
  assert.equal(reply.querySelector('blockquote p').textContent, '原文');
  assert.equal(reply.querySelector('code').textContent, '**示例**');
});

test('流式回复补全标记后呈现强调，原始 HTML 与图片保持为文本', () => {
  assert.equal(render('**未完').textContent.trim(), '**未完');
  assert.equal(render('**未完待续**').querySelector('strong').textContent, '未完待续');
  const reply = render('<button>文字</button> ![图示](https://example.org/image) [资料](https://example.org/)');
  assert.equal(reply.querySelector('button, img'), null);
  assert.match(reply.textContent, /<button>文字<\/button> 图示/);
  assert.equal(reply.querySelector('a').href, 'https://example.org/');
});
