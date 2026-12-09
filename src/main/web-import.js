import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import { Readability } from '@mozilla/readability';
import createDOMPurify from 'dompurify';
import ipaddr from 'ipaddr.js';
import { JSDOM } from 'jsdom';
import { parseToolArguments, extractTool } from './tools.ts';
import { prompt } from './ai/prompts/index.ts';
import { Agent, fetch } from 'undici';
import { streamModel } from './llm.ts';
import { modelConfiguration } from './model-settings.ts';
import { traceData, traceStep } from './ai/observability/runtime.ts';

const redirects = new Set([301, 302, 303, 307, 308]);
const articleTags = [
  'article',
  'section',
  'div',
  'span',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'blockquote',
  'pre',
  'code',
  'strong',
  'b',
  'em',
  'i',
  'sup',
  'sub',
  'br',
  'hr',
  'a',
  'figure',
  'figcaption',
  'img',
  'table',
  'caption',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
];
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const syntheticRange = ipaddr.parseCIDR('198.18.0.0/15');

/** 检查 IP 是否属于公网单播范围，同时识别 IPv4 映射的 IPv6 地址。 */
function isPublicIp(ip) {
  return ipaddr.process(ip).range() === 'unicast';
}

/** 某些本机代理返回保留网段的虚拟地址。通过 HTTPS DNS 取得可验证的公网地址后再拨号。 */
async function resolveSyntheticHost(host, family) {
  const recordTypes = family === 4 ? ['A'] : family === 6 ? ['AAAA'] : ['A', 'AAAA'];
  const responses = await Promise.allSettled(
    recordTypes.map(async (type) => {
      const url = new URL('https://cloudflare-dns.com/dns-query');
      url.search = new URLSearchParams({ name: host, type });
      const response = await globalThis.fetch(url, {
        headers: { accept: 'application/dns-json' },
        signal: AbortSignal.timeout(2500),
      });
      if (!response.ok) return [];
      const result = await response.json();
      return (result.Answer || [])
        .filter((record) => record.type === (type === 'A' ? 1 : 28))
        .map((record) => ({ address: record.data, family: isIP(record.data) }))
        .filter((record) => record.family !== 0 && isPublicIp(record.address));
    }),
  );
  return responses.flatMap((response) => (response.status === 'fulfilled' ? response.value : []));
}

const dispatcher = new Agent({
  connect: {
    // 在实际连接的 DNS 查询中筛选地址，避免预查与拨号使用不同地址。
    lookup(host, options, callback) {
      lookup(host, { ...options, all: true }, (error, addresses) => {
        if (error) return callback(error);
        const publicAddresses = addresses.filter(({ address }) => isPublicIp(address));
        const synthetic =
          addresses.length &&
          addresses.every(
            ({ address, family }) => family === 4 && ipaddr.parse(address).match(syntheticRange),
          );
        const allowed =
          publicAddresses.length || !synthetic
            ? Promise.resolve(publicAddresses)
            : resolveSyntheticHost(host, options.family);
        void allowed.then((addresses) => {
          if (!addresses.length) return callback(new Error('只能读取公开网页。'));
          if (options.all) return callback(null, addresses);
          const { address, family } = addresses[0];
          callback(null, address, family);
        }, callback);
      });
    },
  },
});

/** 解析公开 HTTP(S) 链接，并移除与网页抓取无关的片段标识。 */
export function publicWebUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('请输入有效的网页链接。');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('请输入以 https:// 或 http:// 开头的网页链接。');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    (!isIP(hostname) && (!hostname.includes('.') || /\.(?:localhost|local|internal)$/.test(hostname))) ||
    (isIP(hostname) && !isPublicIp(hostname))
  ) {
    throw new Error('只能读取公开的 HTTP 或 HTTPS 网页。');
  }
  url.hash = '';
  return url;
}

/** 微信内置验证窗口仅接收公众号文章链接。 */
export function weChatArticleUrl(value) {
  const url = publicWebUrl(value);
  if (url.origin !== 'https://mp.weixin.qq.com' || !/^\/s(?:\/[\w-]+)?\/?$/.test(url.pathname)) {
    throw new Error('请输入有效的微信公众号文章链接。');
  }
  return url;
}

/** 识别微信将文章跳转到验证页时使用的地址。 */
export function isWeChatVerificationUrl(value) {
  if (!value) return false;
  const url = URL.parse(value);
  return url?.hostname === 'mp.weixin.qq.com' && url.pathname === '/mp/wappoc_appmsgcaptcha';
}

/** 给应用界面明确区分微信验证与正文解析失败。 */
function weChatVerificationRequired() {
  return Object.assign(new Error('微信要求完成访问验证。请打开微信验证窗口，按页面提示操作。'), {
    code: 'WECHAT_VERIFICATION_REQUIRED',
  });
}

/** 按同一超时和字节上限下载目标，每次重定向都重新检查目的地址。 */
async function download(startUrl, signal, limit, accept, allowsType) {
  let url = startUrl;
  for (let hop = 0; hop <= 5; hop += 1) {
    const response = await fetch(url, { dispatcher, redirect: 'manual', signal, headers: { accept } });
    if (redirects.has(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || hop === 5) throw new Error('网页重定向次数过多或缺少目标。');
      url = publicWebUrl(new URL(location, url).href);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`网页无法访问（HTTP ${response.status}）。`);
    }

    const contentType = response.headers.get('content-type') || '';
    const mime = contentType.split(';', 1)[0].trim().toLowerCase();
    if (!allowsType(mime) || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw new Error('链接返回的文件类型或大小不适合导入。');
    }
    if (!response.body) throw new Error('网页没有返回可读数据。');

    const chunks = [];
    let size = 0;
    for await (const bytes of response.body) {
      size += bytes.length;
      if (size > limit) throw new Error('链接返回的文件太大，无法导入。');
      chunks.push(bytes);
    }
    return { url, contentType, mime, bytes: Buffer.concat(chunks, size) };
  }
}

/** 将允许的图片保存为本地内嵌数据，失败时保留图片说明。 */
async function preserveImage(image, index, pageUrl, signal) {
  const alt = image.getAttribute('alt') || '';
  if (index < 12) {
    try {
      const url = publicWebUrl(new URL(image.getAttribute('src'), pageUrl).href);
      const result = await download(url, signal, 1024 * 1024, 'image/*', (mime) => imageTypes.has(mime));
      image.setAttribute('src', `data:${result.mime};base64,${result.bytes.toString('base64')}`);
      return;
    } catch {
      // 正文在图片缺失时仍可导入和阅读。
    }
  }
  image.replaceWith(image.ownerDocument.createTextNode(alt));
}

/** 从微信原生正文容器提取文章，并恢复页面使用的懒加载图片地址。 */
function readWeChatArticle(document, metadata) {
  const source = document.querySelector('#js_content');
  if (!source) return null;
  const content = source.cloneNode(true);
  for (const image of content.querySelectorAll('img[data-src]')) {
    image.setAttribute('src', image.getAttribute('data-src'));
  }
  return {
    content: content.innerHTML,
    textContent: content.textContent,
    title:
      metadata?.title ||
      document.querySelector('#activity-name')?.textContent ||
      document.querySelector('meta[property="og:title"]')?.content,
    byline: metadata?.byline || document.querySelector('#js_name')?.textContent,
  };
}

/** X Articles use a separate layout with a dedicated body in the public HTML. */
function readXArticle(document) {
  const body = document.querySelector('.x-article-body');
  if (!body) return null;
  return {
    content: body.innerHTML,
    title:
      document.querySelector('meta[property="og:title"]')?.content ||
      document.querySelector('h1.font-article')?.textContent,
    byline: document.querySelector('meta[name="author"]')?.content,
  };
}

/** Keep line boundaries in text extracted from compact article markup. */
function articleBodyText(body) {
  const content = body.cloneNode(true);
  for (const block of content.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,pre')) block.append('\n');
  for (const lineBreak of content.querySelectorAll('br')) lineBreak.replaceWith('\n');
  return content.textContent;
}

/** 共用下载和验证窗口的正文清理，且验证页永远不会作为资料保存。 */
export async function extractArticleHtml(originalUrl, pageUrl, html, options = {}) {
  if (isWeChatVerificationUrl(pageUrl.href)) throw weChatVerificationRequired();
  const dom = new JSDOM(html, { url: pageUrl.href, contentType: options.contentType || 'text/html' });
  try {
    const { document } = dom.window;
    const isWeChat = pageUrl.hostname === 'mp.weixin.qq.com';
    const isXArticle =
      /^(?:www\.)?(?:x|twitter)\.com$/i.test(pageUrl.hostname) &&
      /^\/[a-z0-9_]+\/article\/\d+\/?$/i.test(pageUrl.pathname);
    let article;
    if (isWeChat) article = readWeChatArticle(document, options.metadata);
    else if (isXArticle) article = readXArticle(document);
    else article = new Readability(document, { charThreshold: 120, maxElemsToParse: 100_000 }).parse();
    if (isWeChat && !article && document.querySelector('#js_verify, #js_verify_btn')) {
      throw weChatVerificationRequired();
    }
    const missingBody = isXArticle
      ? 'X 页面未返回可导入的文章正文。请在浏览器打开并确认可以阅读全文。'
      : '未能提取可阅读的正文。请确认链接可公开访问。';
    if (!article?.content) throw new Error(missingBody);
    const body = document.createElement('div');
    body.innerHTML = createDOMPurify(dom.window).sanitize(article.content, {
      ALLOWED_TAGS: articleTags,
      ALLOWED_ATTR: ['id', 'href', 'src', 'alt', 'title', 'colspan', 'rowspan', 'start', 'dir'],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    });

    for (const link of body.querySelectorAll('a[href]')) {
      const href = link.getAttribute('href');
      try {
        if (!href.startsWith('#')) {
          const target = new URL(href, pageUrl);
          publicWebUrl(target.href);
          link.setAttribute('href', target.href);
        }
      } catch {
        link.removeAttribute('href');
      }
    }
    const images = [...body.querySelectorAll('img[src]')];
    const imageSignal = options.signal || AbortSignal.timeout(12_000);
    await Promise.all(images.map((image, index) => preserveImage(image, index, pageUrl, imageSignal)));
    const text = (
      isXArticle ? articleBodyText(body) : isWeChat ? body.textContent : article.textContent
    ).trim();
    if ((!isWeChat && text.length < 20) || (isWeChat && !text && !body.querySelector('img[src]'))) {
      throw new Error(missingBody);
    }
    return {
      title: article.title?.trim() || pageUrl.hostname,
      source: originalUrl.href,
      finalUrl: pageUrl.href,
      byline: article.byline?.trim() || '',
      html: body.innerHTML,
      text,
    };
  } finally {
    dom.window.close();
  }
}

/** 通过公开网络下载网页快照，再沿共用路径提取正文。 */
async function extractArticle(originalUrl) {
  const signal = AbortSignal.timeout(15_000);
  const page = await download(
    originalUrl,
    signal,
    8 * 1024 * 1024,
    'text/html,application/xhtml+xml',
    (mime) => mime === 'text/html' || mime === 'application/xhtml+xml',
  );
  return extractArticleHtml(originalUrl, page.url, page.bytes, { contentType: page.contentType, signal });
}

/** 只向模型暴露本次导入工具。模型不可用时，应用仍可直接提取同一个链接。 */
export async function importArticle(value, readArticle = extractArticle) {
  const url = publicWebUrl(value);
  // The caller supplies the URL out of band. Neither the model nor the trace needs the link or HTML.
  return traceStep(
    'reading.web_import',
    'chain',
    () => ({ modelConfigured: Boolean(modelConfiguration().apiKey) }),
    () => importPublicArticle(url, readArticle),
    ({ importMethod, text }) => ({ importMethod, characters: text?.length ?? 0 }),
  );
}

async function importPublicArticle(url, readArticle) {
  let calls = [];
  if (modelConfiguration().apiKey) {
    const stream = streamModel({
      phase: 'web_import',
      promptId: 'web.import',
      messages: [{ role: 'user', content: prompt('web.import') }],
      tools: [extractTool],
      toolChoice: { type: 'function', function: { name: extractTool.name } },
      signal: AbortSignal.timeout(4000),
    });
    const result = await stream.result();
    if (result.stopReason === 'toolUse') {
      calls = result.content.filter((block) => block.type === 'toolCall');
    }
  }
  try {
    for (const call of calls) {
      const article = await traceStep(
        call.name === extractTool.name ? extractTool.name : 'reading.tool.rejected',
        'tool',
        () => ({ tool_call_id: call.id }),
        async () => {
          const args = parseToolArguments(call, extractTool);
          traceData(() => ({ inputs: { arguments: args } }));
          if (!args) return null;
          return { ...(await readArticle(url)), importMethod: 'agent' };
        },
        (result) =>
          result
            ? { importMethod: result.importMethod, characters: result.text?.length ?? 0, isError: false }
            : { rejected: true, isError: true },
      );
      if (article) return article;
    }
    return { ...(await readArticle(url)), importMethod: 'local' };
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      throw new Error('网页读取超时，可以稍后重试。', { cause: error });
    }
    if (error instanceof TypeError && error.message === 'fetch failed') {
      throw new Error('无法连接公开网页。请检查网络或换一个链接。', { cause: error });
    }
    throw error;
  }
}
