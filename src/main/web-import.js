import { lookup } from 'node:dns';
import { isPublicIp, publicWebUrl } from './public-web-url.js';
export { publicWebUrl } from './public-web-url.js';
import { isIP } from 'node:net';
import { MIMEType } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { Readability } from '@mozilla/readability';
import createDOMPurify from 'dompurify';
import ipaddr from 'ipaddr.js';
import { JSDOM } from 'jsdom';
import { Agent, fetch } from 'undici';
import { modelConfiguration } from './model-settings.ts';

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
export class SyntheticWebAddressError extends Error {}
export class UnverifiedProxyAddressError extends Error {}

// 仅接受所问主机与其 CNAME 链上的同族公网记录，忽略其它附带的 Answer。
function dnsAddresses(payload, host, family) {
  const type = family === 4 ? 1 : 28;
  const name = (value) => (typeof value === 'string' ? value.toLowerCase().replace(/\.$/, '') : '');
  const expected = name(host);
  if (
    payload?.Status !== 0 ||
    !Array.isArray(payload.Question) ||
    !payload.Question.some((q) => name(q?.name) === expected && q?.type === type) ||
    !Array.isArray(payload.Answer) ||
    payload.Answer.length > 256
  )
    return [];
  const aliases = new Map(
    payload.Answer.filter((r) => r?.type === 5 && name(r.data)).map((r) => [name(r.name), name(r.data)]),
  );
  const names = new Set();
  for (let owner = expected; owner && !names.has(owner); owner = aliases.get(owner)) names.add(owner);
  return payload.Answer.filter(
    (record) =>
      record?.type === type &&
      names.has(name(record.name)) &&
      typeof record.data === 'string' &&
      isIP(record.data) === family &&
      isPublicIp(record.data),
  ).map(({ data: address }) => ({ address, family }));
}

async function readDnsResponse(response, signal) {
  const limit = 65536;
  const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (
    !response.ok ||
    !['application/dns-json', 'application/json'].includes(mime) ||
    Number(response.headers.get('content-length')) > limit ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error('公开 DNS 未返回可验证的响应。');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    total += chunk.byteLength;
    if (total > limit) throw new Error('公开 DNS 响应过大。');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
}

/** 某些本机代理返回虚拟地址；仅在宿主授权时向固定解析器提交主机名。 */
export async function resolveSyntheticHost(host, family, parentSignal, client = globalThis.fetch) {
  if (
    typeof host !== 'string' ||
    host.length > 254 ||
    isIP(host) ||
    !/^(?:[a-z0-9-]+\.)+[a-z0-9-]+\.?$/i.test(host)
  )
    return [];
  const timeout = AbortSignal.timeout(2500);
  const signal = parentSignal ? AbortSignal.any([timeout, parentSignal]) : timeout;
  signal.throwIfAborted();
  const families = family === 4 || family === 6 ? [family] : [4, 6];
  const responses = await Promise.allSettled(
    families.map(async (version) => {
      const url = new URL('https://cloudflare-dns.com/dns-query');
      url.search = new URLSearchParams({ name: host, type: version === 4 ? 'A' : 'AAAA' });
      const response = await client(url, {
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { accept: 'application/dns-json' },
        signal,
      });
      return dnsAddresses(await readDnsResponse(response, signal), host, version);
    }),
  );
  parentSignal?.throwIfAborted();
  return responses.flatMap((response) => (response.status === 'fulfilled' ? response.value : []));
}
// 筛选的地址直接交给实际连接，避免先检查一次、拨号时再次解析。
export function publicAddressLookup(resolve = lookup, syntheticResolver, signal) {
  return (host, options, callback) => {
    if (signal?.aborted) return callback(signal.reason);
    resolve(host, { ...options, all: true }, (error, addresses) => {
      if (signal?.aborted) return callback(signal.reason);
      if (error) return callback(error);
      const publicAddresses = addresses.filter(({ address }) => isPublicIp(address));
      const synthetic =
        addresses.length &&
        addresses.every(({ address, family }) => family === 4 && ipaddr.parse(address).match(syntheticRange));
      if (synthetic && !syntheticResolver)
        return callback(new SyntheticWebAddressError('只能读取公开网页。系统 DNS 仅返回了虚拟 IP。'));
      const allowed = synthetic ? syntheticResolver(host, options.family) : Promise.resolve(publicAddresses);
      void allowed.then((addresses) => {
        if (signal?.aborted) return callback(signal.reason);
        if (!addresses.length) return callback(new Error('只能读取公开网页。'));
        if (options.all) return callback(null, addresses);
        const { address, family } = addresses[0];
        callback(null, address, family);
      }, callback);
    });
  };
}

const dispatcher = new Agent({ connect: { lookup: publicAddressLookup(lookup, resolveSyntheticHost) } });
const evidenceDispatcher = new Agent({ connect: { lookup: publicAddressLookup() } });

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
async function download(startUrl, signal, limit, accept, allowsType, client = fetch, network = dispatcher) {
  let url = startUrl;
  for (let hop = 0; hop <= 5; hop += 1) {
    signal.throwIfAborted();
    const response = await client(url, {
      dispatcher: network,
      redirect: 'manual',
      signal,
      headers: { accept },
    });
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
      signal.throwIfAborted();
      size += bytes.length;
      if (size > limit) throw new Error('链接返回的文件太大，无法导入。');
      chunks.push(bytes);
    }
    return { url, contentType, mime, bytes: Buffer.concat(chunks, size) };
  }
}

/** 将允许的图片保存为本地内嵌数据，失败时保留图片说明。 */
async function preserveImage(image, index, pageUrl, loadImage) {
  const alt = image.getAttribute('alt') || '';
  if (index < 12) {
    try {
      const url = publicWebUrl(new URL(image.getAttribute('src'), pageUrl).href);
      const result = await loadImage(url);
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

function declaredCover(document, pageUrl) {
  for (const field of ['og:image', 'twitter:image', 'twitter:image:src']) {
    const value = document.querySelector(`meta[property="${field}"],meta[name="${field}"]`)?.content.trim();
    if (!value) continue;
    try {
      return publicWebUrl(new URL(value, pageUrl).href);
    } catch {
      // An invalid declaration does not rule out another public image.
    }
  }
}

/** 共用下载和验证窗口的正文清理，且验证页永远不会作为资料保存。 */
export async function extractArticleHtml(originalUrl, pageUrl, html, options = {}) {
  if (isWeChatVerificationUrl(pageUrl.href)) throw weChatVerificationRequired();
  const dom = new JSDOM(html, { url: pageUrl.href, contentType: options.contentType || 'text/html' });
  try {
    const { document } = dom.window;
    const coverUrl = !options.textOnly && declaredCover(document, pageUrl);
    const published =
      options.textOnly &&
      document.querySelector(
        'meta[property="article:published_time"], meta[itemprop="datePublished"], time[itemprop="datePublished"]',
      );
    const publishedAt =
      published && (published.getAttribute('content') || published.getAttribute('datetime'));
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

    // JSDOM 默认不运行脚本、不加载资源。证据读取也跳过导入时单独下载图片的步骤。
    if (options.textOnly) {
      options.signal.throwIfAborted();
      const text = articleBodyText(body).trim();
      if (text.length < 20) throw new Error(missingBody);
      return {
        title: article.title?.trim() || pageUrl.hostname,
        text,
        finalUrl: pageUrl.href,
        ...(publishedAt && { publishedAt }),
      };
    }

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
    // Share in-flight downloads when the lead image is also the declared cover.
    const pending = new Map();
    function loadImage(url) {
      if (!pending.has(url.href)) {
        pending.set(
          url.href,
          download(
            url,
            imageSignal,
            1024 * 1024,
            'image/*',
            (mime) => imageTypes.has(mime),
            options.imageClient,
          ),
        );
      }
      return pending.get(url.href);
    }
    const [webCover] = await Promise.all([
      coverUrl
        ? loadImage(coverUrl).then(
            (result) => result.bytes,
            () => null,
          )
        : null,
      ...images.map((image, index) => preserveImage(image, index, pageUrl, loadImage)),
    ]);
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
      ...(webCover && { webCover }),
      html: body.innerHTML,
      text,
    };
  } finally {
    dom.window.close();
  }
}

/** 仅限本轮搜索返回的候选；调用方持有候选列表，站点仅接收公开页 GET。 */
export async function readPublicSearchPage(value, signal, options = {}) {
  const {
    proxyCompatibility = false,
    client = globalThis.fetch,
    resolve = lookup,
    dnsClient = globalThis.fetch,
  } = typeof options === 'function' ? { client: options } : options;
  const url = publicWebUrl(value);
  // 代理模式的连接和 DoH 请求受本次读取的 signal 约束，退出即销毁连接池。
  const proxyDispatcher =
    proxyCompatibility === true
      ? new Agent({
          connect: {
            lookup: publicAddressLookup(
              resolve,
              async (host, family) => {
                const addresses = await resolveSyntheticHost(host, family, signal, dnsClient);
                if (!addresses.length)
                  throw new UnverifiedProxyAddressError('公开 DNS 没有返回可验证的公网地址。');
                return addresses;
              },
              signal,
            ),
          },
        })
      : null;
  let page;
  try {
    page = await download(
      url,
      signal,
      1024 * 1024,
      'text/html,application/xhtml+xml,text/plain',
      (mime) => ['text/html', 'application/xhtml+xml', 'text/plain'].includes(mime),
      client,
      proxyDispatcher || evidenceDispatcher,
    );
  } finally {
    await proxyDispatcher?.destroy();
  }
  signal.throwIfAborted();
  if (page.mime === 'text/plain') {
    const charset = new MIMEType(page.contentType).params.get('charset') || 'utf-8';
    return {
      title: page.url.hostname,
      text: new TextDecoder(charset, { fatal: true }).decode(page.bytes),
      finalUrl: page.url.href,
    };
  }
  // DOM 解析是同步计算；隔离后即使站点返回复杂文档，取消和总时限也能终止解析。
  const payload = {
    task: 'extract-search-text',
    url: page.url.href,
    bytes: page.bytes,
    contentType: page.contentType,
  };
  const parser = new Worker(new URL(import.meta.url), {
    workerData: payload,
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  return new Promise((resolve, reject) => {
    const abort = () => {
      reject(signal.reason);
      void parser.terminate();
    };
    signal.addEventListener('abort', abort, { once: true });
    parser.once('message', (page) => (page ? resolve(page) : reject(new Error('未能提取可阅读的正文。'))));
    parser.once('error', reject);
    parser.once('exit', () => {
      signal.removeEventListener('abort', abort);
      reject(new Error('网页解析已结束。'));
    });
  });
}

if (!isMainThread && workerData?.task === 'extract-search-text') {
  try {
    const url = publicWebUrl(workerData.url);
    const page = await extractArticleHtml(url, url, workerData.bytes, {
      contentType: workerData.contentType,
      signal: new AbortController().signal,
      textOnly: true,
    });
    parentPort.postMessage(page);
  } catch {
    parentPort.postMessage(null);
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
  const { traceStep } = await import('./ai/observability/runtime.ts');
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
  const { traceData, traceStep } = await import('./ai/observability/runtime.ts');
  const { parseToolArguments, extractTool } = await import('./tools.ts');
  let calls = [];
  if (modelConfiguration().apiKey) {
    const [{ prompt }, { streamModel }] = await Promise.all([
      import('./ai/prompts/index.ts'),
      import('./llm.ts'),
    ]);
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
