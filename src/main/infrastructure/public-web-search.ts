import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Source } from '../domain/reading.ts';
import {
  publicWebUrl,
  readPublicSearchPage,
  SyntheticWebAddressError,
  UnverifiedProxyAddressError,
  type PublicPage,
} from '../web-import.js';

const searchUrl = 'https://api.deepseek.com/v1/tools/search';
const maxSearchBytes = 128 * 1024;
const maxExcerptLength = 600;
const queryWords = new Intl.Segmenter('zh', { granularity: 'word' });
const generic = new Set(
  '的 了 在 是 有 和 或 与 吗 呢 一下 什么 查询 搜索 查找 查 网上 上网 网络 联网 公开 信息 资料 相关 官方 现在 目前 最新 今天 请 帮我 有关 定义 含义 解释 意思 怎么 如何 为什么 知识 概念 a an the and of in on is are was were does do i we you me to for what why how who when please search internet online web public official current latest information explain explanation define definition meaning about'.split(
    ' ',
  ),
);
const searchResponse = z.object({ results: z.array(z.unknown()).max(5) });
// 只保留读取器用到的元数据。搜索摘要、图标和服务商返回的正文不进入证据。
const searchHit = z.object({
  title: z.string().max(4096),
  url: z.string().max(4096),
  rerank_score: z.number().min(0).max(3),
  authority: z.number().int().min(-1).max(4),
  date: z.iso.datetime({ offset: true }).nullable(),
});

function canonicalUrl(value: string) {
  const url = publicWebUrl(value);
  const tracking = [...url.searchParams.keys()].filter((key) => /^(utm_.*|fbclid|gclid)$/i.test(key));
  for (const key of tracking) url.searchParams.delete(key);
  return url;
}

function candidates(payload: unknown) {
  const parsed = searchResponse.parse(payload);
  const seen = new Set<string>();
  const ranked = parsed.results.flatMap((entry) => {
    const hit = searchHit.safeParse(entry);
    if (!hit.success) return [];
    let url: URL;
    try {
      url = canonicalUrl(hit.data.url);
    } catch {
      return [];
    }
    if (seen.has(url.href)) return [];
    seen.add(url.href);
    return [{ url, score: hit.data.rerank_score, authority: hit.data.authority, date: hit.data.date }];
  });
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      b.authority - a.authority ||
      Date.parse(b.date ?? '1970-01-01') - Date.parse(a.date ?? '1970-01-01'),
  );
  const [first, ...others] = ranked;
  if (!first) return [];
  const second = others.find((other) => other.url.hostname !== first.url.hostname) ?? others[0];
  return second ? [first, second] : [first];
}

async function searchJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (
    response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
    Number(response.headers.get('content-length')) > maxSearchBytes ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error('搜索响应不可用。');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxSearchBytes) throw new Error('搜索响应过大。');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

// 只移除提问形式，保留专有名词作为整体匹配。拆词命中仅用于低优先级的正文匹配。
function definitionSubject(query: string) {
  const plain = query.toLowerCase().trim();
  const subject = plain
    .replace(/^(?:什么是|何为|请解释|define\s+|(?:what (?:is|are)|definition of)\s+(?:(?:an?|the)\s+)?)/u, '')
    .replace(
      /(?:[的\s]*(?:官方|正式|科学|标准|权威)?(?:定义|含义)|是?什么意思|是什么|\s+(?:definition|meaning))[?？\s]*$/u,
      '',
    )
    .trim();
  return { subject, definition: Boolean(subject && subject !== plain) };
}

const referentialDefinition =
  /(?:将其|把它|将它|该(?:词|术语|概念)|这一(?:术语|概念)|其(?:正式)?定义|它)(?:的)?(?:被)?(?:正式)?(?:定义为|界定为|定义是|是指|指的是|为)|\b(?:it|this term|the term)\s+(?:is|was)\s+defined as\b/iu;

// 名词型查询中的参与者常在正文被写成「人数 + 动作」。人数、动作和完成条件须在同一分句内。
function countedActivity(query: string, text: string) {
  const role = /听众|听者|观众|读者/u.exec(query)?.[0];
  if (!role) return false;
  const verb = role === '观众' ? '看' : role[0];
  const action = /全程|完整/u.test(query)
    ? new RegExp('全程' + verb + '|' + verb + '(?:完|到(?:最后|结束|散场|尾声))', 'u')
    : new RegExp(verb, 'u');
  return text.split(/[，。！？；,;!?]/u).some((clause) => {
    const count = /[\d一二三四五六七八九十百千万两]+\s*[人名]/u.exec(clause);
    return count && action.test(clause.slice(count.index + count[0].length));
  });
}

function directExcerpt(body: string, query: string, title: string) {
  const { subject, definition } = definitionSubject(query);
  const words = [
    ...new Set(
      Array.from(queryWords.segment(query.toLowerCase()))
        .filter((item) => item.isWordLike && !generic.has(item.segment))
        .map((item) => item.segment),
    ),
  ];
  if (!subject || !words.length) return undefined;
  const literal = subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const formal = new RegExp(
    literal +
      '[”」\"\\s]*(?:[的\\s]*(?:正式|科学)?定义(?:是|为)|(?:被|通常|一般|正式)?(?:定义为|界定为|是指|指的是)|\\s+(?:(?:is|are|was)\\s+(?:formally\\s+)?defined as|refers? to|means|denotes)\\b)',
    'iu',
  );
  const describes = new RegExp(
    literal + '[”」\"\\s]*(?:是(?:一[种类个])?|\\s+(?:is|are)\\s+(?:an?|the)\\s)',
    'iu',
  );
  const subjectInTitle = title.toLowerCase().includes(subject);
  const [topic, ...fields] = subject.split(/\s+/u);
  const topicInTitle = topic.length >= 3 && !generic.has(topic) && title.toLowerCase().includes(topic);
  const attribute = fields.at(-1)?.replace(/^(.{2,}?)(?:数量|数)$/u, '$1');
  const rankStep = words.length + 1;
  let best: { text: string; sourceStart: number; sourceEnd: number } | undefined;
  let bestScore = 0;
  let previousStart: number | undefined;
  let firstContent = true;
  for (const paragraph of body.matchAll(/[^\n]+/gu)) {
    for (let offset = 0; offset < paragraph[0].length; offset += maxExcerptLength - 100) {
      let sourceStart = paragraph.index + offset;
      let text = paragraph[0].slice(offset, offset + maxExcerptLength);
      if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
      if (/^[\uDC00-\uDFFF]/.test(text)) continue;
      if (/^\s*(?:首页|目录|当前位置)\s*[:：>»|›/]|^\s*(?:点击查看|登录查看|返回目录)/u.test(text)) continue;
      const lower = text.toLowerCase();
      const coverage = words.reduce((total, word) => total + Number(lower.includes(word)), 0);
      let rank = Number(lower.includes(subject));
      if (definition) {
        if (formal.test(text)) rank = 4;
        else if (describes.test(text)) rank = 2;
        // 指代式定义须能在同句、相邻句/段或文章开头的标题找到主体。
        let priorSentence = '';
        for (const sentence of lower.split(/(?<=[。！？!?])|\.(?=\s|$)/u)) {
          const cue = referentialDefinition.exec(sentence);
          if (cue) {
            const inSentence =
              sentence.slice(0, cue.index).includes(subject) || priorSentence.includes(subject);
            const end = sourceStart + text.length;
            let contextStart = Math.max(previousStart ?? sourceStart, end - maxExcerptLength);
            if (/^[\uDC00-\uDFFF]/.test(body.slice(contextStart, contextStart + 1))) contextStart++;
            const prefix = body.slice(contextStart, sourceStart);
            const fromPrevious = offset === 0 && !priorSentence && prefix.toLowerCase().includes(subject);
            if (inSentence || fromPrevious || (firstContent && subjectInTitle && !priorSentence)) {
              rank = Math.max(rank, 4);
              if (fromPrevious && !lower.includes(subject)) {
                sourceStart = contextStart;
                text = body.slice(sourceStart, end);
              }
              break;
            }
          }
          priorSentence = sentence;
        }
        if (/(?:定义为|界定为|是指|指的是|定义是)\s*[。.]?\s*$/u.test(text)) continue;
        if (rank < 2 || (text.length < 20 && rank < 4)) continue;
      } else if (text.length < 20 || !coverage) {
        // 短公告需有完整陈述。实际读页题名只补主题，数字或事实关系必须来自正文。
        if (!/[。.]$/u.test(text.trim()) || /点击|登录|查看详情|返回|暂无|敬请|[?？]/u.test(text)) continue;
        const hasTopic = topic.length >= 3 && lower.includes(topic);
        if (!hasTopic && !topicInTitle) continue;
        const changed = /(?:改至|改到|移至|改为|调整为|定于|设在|位于).+[\p{L}\d]/u.test(text);
        const quantity = /[\d一二三四五六七八九十百千万两]\s*[人名幅本册页次年月日时点场件张]/u.test(text);
        const schedule =
          hasTopic && changed && (!attribute || /调|改|变|时间|日期|地点|场地/u.test(attribute));
        const detail =
          attribute && attribute.length > 1 && lower.includes(attribute) && (quantity || changed);
        if (!schedule && !detail && !countedActivity(subject, text)) continue;
        rank = 1;
      }
      const score = rank * rankStep + coverage;
      if (score > bestScore) {
        bestScore = score;
        best = { text, sourceStart, sourceEnd: sourceStart + text.length };
      }
    }
    previousStart = paragraph.index;
    if (paragraph[0].length >= 20) firstContent = false;
  }
  return best;
}

function evidence(
  page: PublicPage,
  query: string,
  candidate: { url: URL; date: string | null },
): Source | undefined {
  const url = canonicalUrl(page.finalUrl).href;
  const body = page.text
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/gu, ' ')
    .trim();
  const excerpt = directExcerpt(body, query, page.title);
  if (!excerpt) return undefined;
  const date = page.publishedAt || (candidate.url.href === url && candidate.date);
  const publishedAt =
    date && /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(date) && Number.isFinite(Date.parse(date))
      ? new Date(date).toISOString()
      : undefined;
  return {
    kind: 'web',
    url,
    title: page.title.slice(0, 300),
    ...excerpt,
    contentHash: createHash('sha256').update(body, 'utf8').digest('hex'),
    retrievedAt: new Date().toISOString(),
    ...(publishedAt && { publishedAt }),
  };
}

interface Dependencies {
  getApiKey(): string | Promise<string>;
  proxyCompatibility?: () => boolean;
  searchFetch?: typeof globalThis.fetch;
  readPage?: typeof readPublicSearchPage;
}

function keyBeforeDeadline(key: string | Promise<string>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(key)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

const serviceErrors: ReadonlyMap<number, string> = new Map([
  [400, '公开搜索没有接受本轮查询，请换一组公开搜索词。'],
  [401, 'DeepSeek 搜索密钥未通过验证，请检查官方密钥设置。'],
  [402, 'DeepSeek 搜索余额不足，请检查官方账户余额。'],
  [429, 'DeepSeek 搜索已达限流上限，请稍后重试。'],
]);

// fetch 将连接错误包装为 TypeError；仅识别本机解析器的错误类型，不展示远端错误文本。
function proxyAddressHint(error: unknown) {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof SyntheticWebAddressError)
      return '网页域名只解析到虚拟 IP。请在「设置 → 桌面联网搜索 → 代理兼容模式」开启兼容解析，或将本机代理切换到真实 IP 解析模式后重试。';
    if (error instanceof UnverifiedProxyAddressError)
      return '代理兼容模式已开启，但 Cloudflare DNS 未提供可验证的公网地址。请检查网络或将本机代理切换到真实 IP 解析模式后重试。';
    seen.add(error);
    error = error.cause;
  }
  return undefined;
}

/** 一次调用代表一轮已授权查询，只有本次服务端返回的已验证候选可以进入读取阶段。 */
export function createPublicWebSearch({
  getApiKey,
  proxyCompatibility = () => false,
  searchFetch = globalThis.fetch,
  readPage = readPublicSearchPage,
}: Dependencies) {
  return async (query: string, signal: AbortSignal): Promise<{ sources: Source[]; note?: string }> => {
    signal.throwIfAborted();
    const sources: Source[] = [];
    if (typeof query !== 'string' || query.length > 256 || !query.trim() || [...query].length > 128)
      return { sources, note: '请提供 1 至 128 字的公开搜索词。' };
    const totalMs = 15_000;
    const deadline = performance.now() + totalMs;
    const budget = AbortSignal.any([signal, AbortSignal.timeout(totalMs)]);
    const pageResult = (note: string) => ({
      sources,
      note: sources.length
        ? `已保留 ${sources.length} 页可引用正文。${note}`
        : `未取得可引用的网页正文。${note}`,
    });
    try {
      const key = await keyBeforeDeadline(getApiKey(), budget);
      budget.throwIfAborted();
      if (!key) return { sources, note: '尚未配置 DeepSeek 官方搜索密钥。' };
      const searchSignal = AbortSignal.any([budget, AbortSignal.timeout(5_000)]);
      const response = await searchFetch(searchUrl, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({ query: query.trim(), count: 5, need_content: false }),
        signal: searchSignal,
      });
      searchSignal.throwIfAborted();
      if (!response.ok) {
        await response.body?.cancel();
        searchSignal.throwIfAborted();
        return { sources, note: serviceErrors.get(response.status) ?? 'DeepSeek 公开搜索暂时不可用。' };
      }
      const hits = candidates(await searchJson(response, searchSignal));
      searchSignal.throwIfAborted();
      if (!hits.length) return { sources, note: '公开搜索没有返回可读的候选页面。' };
      const unavailable = '部分候选网页未能取得与主题相关的可引用正文。';
      const pageOptions = { proxyCompatibility: proxyCompatibility() === true };
      const notes = new Set<string>();
      for (const [index, hit] of hits.entries()) {
        budget.throwIfAborted();
        // 两页顺序读取，给第二个候选保留至少一半剩余预算。
        const pageSignal =
          index === 0 && hits.length > 1
            ? AbortSignal.any([
                budget,
                AbortSignal.timeout(Math.max(1, Math.floor((deadline - performance.now()) / 2))),
              ])
            : budget;
        try {
          const page = await readPage(hit.url.href, pageSignal, pageOptions);
          pageSignal.throwIfAborted();
          const source = evidence(page, query, hit);
          if (!source) notes.add(unavailable);
          else if (
            !sources.some(
              (existing) =>
                existing.url === source.url ||
                existing.contentHash === source.contentHash ||
                existing.text === source.text,
            )
          )
            sources.push(source);
        } catch (error) {
          budget.throwIfAborted();
          notes.add(
            pageSignal.aborted || (error instanceof Error && error.name === 'TimeoutError')
              ? '部分候选网页读取超时。'
              : (proxyAddressHint(error) ?? unavailable),
          );
        }
      }
      budget.throwIfAborted();
      return notes.size ? pageResult([...notes].join(' ')) : { sources };
    } catch (error) {
      signal.throwIfAborted();
      if (budget.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
        if (sources.length) return pageResult('其余候选网页读取超时。');
        return { sources, note: '公开搜索或网页读取已超时，请稍后重试。' };
      }
      if (sources.length) return pageResult('其余候选网页读取未完成。');
      return { sources, note: '公开搜索或网页读取未完成，请稍后重试。' };
    }
  };
}
