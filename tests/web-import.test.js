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

test('X 长文读取公开正文容器，保留标题、章节、段落和来源', async () => {
  const url = new URL('https://x.com/example/article/123456789');
  const markup = `<!doctype html>
    <meta property="og:title" content="长文样本"><meta name="author" content="样本作者">
    <div><p>侧栏热门推荐</p>
    <div class="x-article-body"><h3>第一节</h3><p>一段用于验收正文提取的合成文字。</p><p>这是文章的末段。</p>
    <script>throw new Error('input page script')</script>
    </div><button>关注作者</button></div>`;
  const article = await extractArticleHtml(url, url, markup);
  assert.equal(article.title, '长文样本');
  assert.equal(article.byline, '样本作者');
  assert.equal(article.source, url.href);
  assert.equal(article.text, '第一节\n一段用于验收正文提取的合成文字。\n这是文章的末段。');
  assert.match(article.html, /<h3>第一节<\/h3>/);
  assert.doesNotMatch(article.html, /侧栏热门推荐|关注作者|<script>/);
});

test('X 长文地址返回登录提示或摘要时不会作为全文保存', async () => {
  const url = new URL('https://x.com/example/article/123456789');
  const message = '请登录以阅读长文、回复作者并查看更新。'.repeat(8);
  const login = `<article><h1>登录以继续</h1><p>${message}</p></article>`;
  await assert.rejects(extractArticleHtml(url, url, login), /X 页面未返回可导入的文章正文/);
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
