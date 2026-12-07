import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLibrary } from '../src/main/library.js';
import { extractArticleHtml, isWeChatVerificationUrl } from '../src/main/web-import.js';

const source = new URL('https://mp.weixin.qq.com/s/reader-sample');
const gate = new URL('https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha', source);
const challenge = '<h1 id="tips">环境异常</h1><p>当前环境异常，完成验证后即可继续访问。</p><button id="js_verify">去验证</button>';

test('微信验证页不会作为文章导入', async () => {
  assert.equal(isWeChatVerificationUrl(gate.href), true);
  await assert.rejects(extractArticleHtml(source, gate, challenge), { code: 'WECHAT_VERIFICATION_REQUIRED' });
  await assert.rejects(extractArticleHtml(source, source, challenge), { code: 'WECHAT_VERIFICATION_REQUIRED' });
});

test('微信文章提取只读取正文容器并保留段落结构', async () => {
  const markup = `<!doctype html>
    <h1 id="activity-name">阅读示例</h1><a id="js_name">作者</a>
    <p>站点操作提示</p>
    <div id="js_content"><h2>正文标题</h2><p>这一篇是微信文章。</p><ul><li>保留列表</li></ul>
    <script>throw new Error('input page script')</script></div>`;
  const article = await extractArticleHtml(source, source, markup);
  assert.equal(article.title, '阅读示例');
  assert.equal(article.byline, '作者');
  assert.match(article.html, /<h2>正文标题<\/h2>/);
  assert.match(article.html, /<li>保留列表<\/li>/);
  assert.doesNotMatch(article.html, /站点操作提示|<script>/);
});

test('旧版本保存的验证页从书架隐藏，保留上次文章的重试入口', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reader-verification-test-'));
  try {
    const library = createLibrary(root);
    const { item } = await library.addArticle({
      title: '环境异常', source: source.href, finalUrl: gate.href,
      html: challenge, text: '当前环境异常，完成验证后即可继续访问。',
    });
    await writeFile(join(root, 'reading-state.json'), JSON.stringify({ active: item.id, locations: {} }));
    const state = await library.list();
    assert.deepEqual(state.items, []);
    assert.equal(state.weChatRetryUrl, source.href);
    assert.equal((await library.get(item.id)).item.id, item.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
