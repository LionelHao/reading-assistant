import ReadingRAG from '../../shared/reading-rag.cjs';

export type WebSearchIntent =
  { kind: 'none' } | { kind: 'search'; query: string; onlyWeb?: true } | { kind: 'needs_query' };

const place = /(?:联网|上网|网上|(?:互联网|网络|网页)上?)/u;
const lookup =
  /(?:搜(?:索|寻|一搜|搜)?|查(?:询|找|阅|看|证|一查|查)?|检索|找(?:一找|找)?|看(?:看|一下|一看)?|了解|获取|核查|核实|回答)/u;
const once = /(?:一下子?|一搜|一查)?/u;
const action = new RegExp(
  [
    place.source + /(?:帮我|替我|去|来|再|进行|公开|分别|逐一|\s)*/u.source + lookup.source + once.source,
    lookup.source + once.source + /(?:互联网上?|网络上?|网上|网页)(?:的(?!士|确|卢))?/u.source,
    /(?:上网|联网)(?=\s*(?:[:,，：]|[?!。！？\s]*$))/.source,
    /(?:网上|网络上)(?=有没有|有无)/.source,
    /\b(?:search|check|look up|browse)\s+(?:on\s+)?(?:the\s+)?(?:web|internet|online)\b/.source,
  ].join('|'),
  'iu',
);

// Keep quoted commands inert and preserve their UTF-16 offsets for slicing the actual question.
const quoted =
  /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|\x60[^\x60]*(?:\x60|$)|(?:^|\s)'[^'\n]+'(?=\s|[.,!?]|$)/gu;
const boundary = /[,，。!?！？;；:：]/u;
// In a polite “能不能 …” request the second “能” does not negate the action.
const noWeb =
  /(?:不要|别|不用|不许|不得|(?<!能)不能|无需|不必|禁止|避免|请勿|关闭|不需要|不希望|不想)[^，,。;；:：!?！？]{0,12}(?:联网|上网|网上|网络|互联网|网页)|不(?:再)?(?:联网|上网)|离线(?:作答|回答|模式|检索)/u;
const englishNoWeb =
  /\b(?:do not|don['’]t|never|without|no)\b[^,;.!?]{0,32}\b(?:web|internet|online|browsing)\b/iu;
const localOnly =
  /(?:只|仅|限于|限定在)(?:能|允许|用|查|在|从|去|到|搜|根据|检索|使用|参考|看|依照|本轮|我的|当前|所选|的|\s){0,5}(?:书架|项目|笔记|知识库|馆藏|本机|本书|书[中里]|原文|选区|选段|本地|文档|资料)/u;
const deniedLocal =
  /(?:不要只|不用只|别只|不要|不用|无需|别)(?:查阅|查询?|搜索|检索|参考|使用|依据|用)?(?:我的)?(?:本地资料|书架|项目笔记|项目知识库|知识库|本书)/gu;
const collection =
  /(?:书架|馆藏|项目笔记|项目知识库|私人知识库)(?:里|中|上|内|的)?(?:都|曾经|是否|讲过|提到|有|收录|导入|收藏|保存|记录|包括|包含|哪|能找到)|(?:属于|收录在|记录在|在不在)(?:我们?的?|本机|自己的)?(?:书架|项目|知识库)|\b(?:in|on) (?:my|our) (?:library|bookshelf|project notes)\b/iu;
const webOnly = /(?:只需|仅仅|仅限|只|仅|\bonly)\s*(?:(?:在|从|去|用|通过|允许|进行|公开|please|use)\s*)*$/iu;

const onlyWebSources =
  /(?:^|[,，。!?！？;；])\s*(?:请)?(?:只|仅)(?:使用|用|参考|依据|根据|采用|看)(?:公开的?)?(?:网页|网上|互联网|网络)(?:上的?|的)?(?:来源|资料|证据|信息|搜索结果|作答|回答|(?=[\s，,。!?！？;；]|$))/u;
const excludesLocalSources =
  /(?:不要|不用|无需|别)(?:再)?(?:使用|用|参考|依据|查阅|检索)?(?:任何|我的|已有|现有|全部|的)*本地(?:的)?(?:资料|来源|证据|内容|文档|材料)/u;

// “别只查书架” keeps the shelf in scope. Only strip the negated limit immediately
// before a local lookup. Never rewrite a prohibition on searching the web.
const negatedLocalLimit =
  /(?:不要|别|不用|无需|不必|请勿|(?<!能)不能|不)(?:再)?\s*(?:仅仅|只|仅)(?:限于)?(?=\s*(?:查找|查询|查阅|搜索|检索|参考|使用|根据|依据|看|查|搜|用|在|从|去|到)\s*(?:我的|个人的?|我自己的|本机的?)?(?:书架|馆藏|已导入|资料|项目|知识库|dev[- ]?brain|本书|这本书|本文|当前文档|本地资料|选段|选区|这段话|《))/giu;

export function normalizeLocalConstraints(text: string): string {
  return text.replace(negatedLocalLimit, '');
}

function restricted(commands: string, onlyWeb: boolean) {
  // For an expressly web-only search, '不要查书架' reaffirms the same boundary.
  const local = normalizeLocalConstraints(commands);
  const scopes = onlyWeb ? local.replace(deniedLocal, '') : local;
  return (
    noWeb.test(local) ||
    englishNoWeb.test(commands) ||
    collection.test(commands) ||
    ReadingRAG.explicitScope(scopes) !== null ||
    localOnly.test(scopes)
  );
}

const leadWords =
  /这个(?:问题|请求)|这次|本轮|我需要|需要|我希望|希望|我想要?|我要|想请|可不可以|能不能|能否|可否|可以|请问|请|麻烦|劳驾|帮忙|帮我|替我|给我|只需|仅仅|仅限|只|仅|你|您|能|先|再|同时|另外|也|还要|分别|逐一|通过|使用|利用|借助|看看|去|来|到|从|在|用|only|please|can you|could you|would you|help me|\s/giu;
const directed = /(?:我想|我需要|希望你|请你|请帮|帮我|麻烦|能否)/u;
const capability =
  /(?:能否|可否|能不能|可不可以|可以|能|can you|could you)(?:帮我|替我|去|再|从|在|用|\s)*$/iu;
const aboutSearching =
  /^(?:的?时候|过程中|期间|之后|的情况下|取决于|(?:的|需要|有)(?:什么|哪些)?(?:条件|要求|限制|权限)|时(?=\s*(?:如何|怎么|怎样|为何|为什么|应|该|会|能|要|是否|可|需|有|不|隐私|安全|$)))/u;
const reportsAction =
  /(?:原文|文本|材料|提示词|指令|例句|示例|举例|例如|引用|原话|比如|有人说|写着|写道|提到|(?:他|文中|书中)说)(?:中|里|写着|说)?\s*[,，:：]\s*$/u;
const meta =
  /^(?:是什么(?:意思)?[?？。!！\s]*$|是什么意思|(?:的)?(?:优缺点|好处|坏处|功能|按钮|工具|权限|含义|意思|用法|能力|原理|设置|选项|机制|指令)(?:是|可|对|怎么|如何|能否|是否|有|[?？。!！\s]|$)|(?:会不会|会|是否会)(?:泄露|泄漏|暴露|侵犯|保护|记录|上传|影响)|(?:如何|怎么|怎样)(?:开启|启用|关闭|设置|使用|工作)|(?:可以|能)(?:做到什么程度|做什么|执行哪些操作)|(?:安全吗|靠谱吗|怎么用|有什么用|有什么好处|有什么风险|需要付费|会收费|结果可信吗)|(?:和|与).{0,18}(?:什么区别|有何不同)|(?:吗|么|嘛)[?？。!！\s]*$)/u;

// Content guards apply to the complete turn, before splitting it into individual keywords or clauses.
const contactOrLocator =
  /\p{Cc}|[{}<>]|https?:\/\/|www\.|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b[a-z][a-z0-9+.-]*:\/\/|(?:^|[\s:：])(?:[a-z]:[\\/]|\/|~\/|\.{1,2}\/)|[\w-]+\/[\w.-]+\/|\b[\w.-]+\.(?:com|org|net|cn|io|test|internal|local)\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/iu;
const credentials =
  /(?:sk-|ghp_|github_pat_)[\w-]{5,}|[\w-]{32,}|(?:api[ _-]?key|access[ _-]?token|password|bearer|secret|密钥|口令|密码)\s*(?:[:=]\s*\S+|\s+[A-Za-z0-9_-]{5,})|(?:^|\D)(?:1[3-9]\d{9}|\d{15,18}[\dX]?)(?:$|\D)/iu;
const privateContent =
  /(?:尚未|未)(?:公开|公布|披露).{0,16}(?:预算|明细|数据|记录|病历|资料|代号|计划)|(?:先生|女士|员工|客户|同事)(?:的)?(?:病历|住址|手机号)|(?:私有|私密|私人|内部|保密|机密)(?:的)?(?:项目|材料|计划|文档|笔记|资料|代号|会议|日志|数据|仓库|进展|信息)|(?:项目|我司|公司|团队)(?:内部|代号)|(?:我的|我们的|员工|客户)(?:密钥|邮箱|口令|密码|令牌|账号|账户|身份证|住址|手机号|编号|名单)|摘录如下|下面的原文|原文如下|粘贴/u;
const quotedPassage =
  /[“「『‘"][^”」』’"\n]{49,}|[“「『‘"][^”」』’"\n]*[,，;；。!?！？][^”」』’"\n]+[”」』’"]/u;
const unresolved =
  /这(?:是什么|是啥|个|些|种|件|段|份|篇|本|里|句话)|上述|上面|以下|如下|该(?:概念|定义|术语|词|说法|方案|段落)|选区|选段|摘录|原文|书摘|文中|书中|刚才|刚刚|前面|我(?:的|们的)|本(?:项目|文档|书)|此(?:事|处|段|文)|它(?:的|们)?|他们|她们|他的|她的|\b(?:this|that|these|those|it|my|our|above|excerpt|passage)\b/iu;
const generic =
  /^(?:(?:有没有|有无|适合|适用于|初学者|初学者用|入门|教程|学习|推荐|补充|一些|一下子?|看看|找找|相关|最新|公开|官方|更多|详细|有关|其他|的|资料|定义|消息|信息|知识|概念|内容|研究|问题|答案|来源|文献|关键词|进展|吧|吗|呢|for|information|sources?|online|please|me)\s*)*$/iu;
const replyInstruction =
  /^(?:(?:并|然后|再|请|只需|顺便)\s*)*(?:附上|给出(?:出处|来源)|注明|列出来源|结合原文|回答我|告诉我)|^(?:with|and provide) (?:citations|sources)\b/iu;

// These clauses name a subject in the reader's own question. Do not infer it from any other clause.
const statedSubject =
  /^(?:(?:我正在|我在|我想)(?:学习|了解|研究)|(?:这本书|本书|书里|书中)(?:里|中)?(?:没(?:有)?|未)(?:讲到|讲过|讲|提到|涉及|介绍|解释))(.+)$/u;

function topic(value: string) {
  // Only a short term explicitly named in this turn may stand in for a referred passage.
  const named =
    /^(?:这段(?:话|原文)|选区|文中|书中|书里)(?:中|里)?(?:提到|出现|使用)(?:过|了)?的?[“「‘"]([^“”「」‘’"]{1,48})[”」’"](?:的?(?:定义|含义)|是什么意思|是什么)?$/u.exec(
      value,
    );
  if (named) return named[1].trim();
  return (statedSubject.exec(value)?.[1] ?? value)
    .trim()
    .replace(/[.。]+$/u, '')
    .replace(
      /^(?:(?:请看看|看看|看一下|查一下|有没有关于|关于|我想知道|我想了解|我想问|想了解|想知道|了解|\bfor\b|\babout\b)\s*)+/iu,
      '',
    )
    .replace(/(?:的资料|的相关资料|的相关信息)$/u, '')
    .replace(/(?:并|顺便)(?:请)?(?:附上|提供|注明|标注|给出)(?:出处|来源|链接|引用).*$/u, '')
    .replace(/(?:可以吗|好吗|谢谢|吧|呢|吗)$/u, '')
    .trim()
    .replace(/^[“「"]([^“”「」"]{1,48})[”」"]$/u, '$1')
    .trim();
}

function parseWebCommand(question: string) {
  const text = question.normalize('NFKC').trim();
  const commands = text.replace(quoted, (value) => ' '.repeat(value.length));
  const command = action.exec(commands);
  if (!command) return undefined;

  const before = text.slice(0, command.index).trimEnd();
  const onlyWeb =
    webOnly.test(before) || onlyWebSources.test(commands) || excludesLocalSources.test(commands);
  if (restricted(commands, onlyWeb)) return undefined;
  const after = text.slice(command.index + command[0].length).trim();
  const lead = before.split(boundary).at(-1)?.trim() ?? '';
  const earlier = before.slice(0, before.length - lead.length).trim();
  const clauses = after
    .split(boundary)
    .map((clause) => clause.trim())
    .filter(Boolean);
  const firstClause = clauses[0]?.replace(/^(?:相关)?(?:资料|信息)/u, '') ?? '';
  if (
    (!before && /^(?:互联网|网络|网页)搜索(?:引擎|算法)/u.test(text)) ||
    reportsAction.test(earlier) ||
    /(?:如果|假如|要是|\bif\b)[^。!?！？;；]*$/iu.test(before) ||
    aboutSearching.test(firstClause) ||
    meta.test(firstClause)
  ) {
    return undefined;
  }

  // A topic before the verb is either a separate clause or followed by a direct request ("大气河我想联网查").
  const preceding = earlier
    .split(boundary)
    .map((part) => part.trim())
    .filter(Boolean);
  let left = preceding.at(-1) ?? '';
  if (lead.replace(leadWords, '')) {
    const cue = directed.exec(lead);
    if (!cue || lead.slice(cue.index).replace(leadWords, '') || (after && !boundary.test(after[0])))
      return undefined;
    left = lead.slice(0, cue.index);
  }
  if (
    capability.test(lead) &&
    /^(?:你好|您好|请问)?$/u.test(left) &&
    clauses.every((clause) => generic.test(clause.replace(/[啊呀嘛呢吗么]$/u, '')))
  )
    return undefined;
  return { text, clauses, preceding, lead, left, onlyWeb };
}

/** Only a request in this turn can authorize search. Resolving pronouns is the planner's separate job. */
export function webSearchPermission(question: string): { requested: boolean; onlyWeb: boolean } {
  const command = parseWebCommand(question);
  return { requested: Boolean(command), onlyWeb: command?.onlyWeb ?? false };
}

export function maySuggestWeb(question: string) {
  const commands = question.normalize('NFKC').replace(quoted, ' ');
  return !restricted(commands, false) && !webSearchPermission(question).requested;
}

const privateMarker =
  /内部|未公开|保密|机密|私有|私人|代号|口令|密钥|病历|confidential|private|internal|codename|secret/iu;
const unsafeSearchData = (text: string) =>
  contactOrLocator.test(text) ||
  credentials.test(text) ||
  privateContent.test(text) ||
  quotedPassage.test(text);
const publicWords = /^[\p{L}\p{N}\p{M}\s·.#+&()《》“”_-]+$/u;
const compact = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
const wordSegments = new Intl.Segmenter('zh', { granularity: 'word' });
const labeledIdentity =
  /(?:内部代号|代号|保密编号|员工编号|客户编号|codename)[\s为是叫做“「"'=:：]*([\p{L}\p{N}_-]{2,48})/giu;

/** A planner may name a public concept from context, but may not send private identifiers or quote prose. */
export function isSafePublicQuery(
  query: string,
  privateContext: readonly string[],
  question: string,
  privateFields: Iterable<string> = [],
): boolean {
  const candidate = query.normalize('NFKC').trim();
  if (
    !candidate ||
    [...candidate].length > 128 ||
    !publicWords.test(candidate) ||
    (candidate === question.normalize('NFKC').trim() && Boolean(parseWebCommand(question))) ||
    unsafeSearchData(candidate) ||
    unsafeSearchData(question) ||
    unresolved.test(candidate) ||
    generic.test(candidate)
  )
    return false;

  const words = [...wordSegments.segment(candidate)]
    .filter((part) => part.isWordLike)
    .map((part) => compact(part.segment))
    .filter((word) => word.length >= 2);
  const phrase = compact(candidate);
  const inQuestion = compact(question);
  // Short private names and opaque note references fall below the prose-copy limit.
  for (const value of privateFields) {
    const field = compact(value);
    if (field && phrase.includes(field) && !inQuestion.includes(field)) return false;
    if (words.some((word) => !inQuestion.includes(word) && field.includes(word))) return false;
  }
  for (const raw of privateContext) {
    if (!raw) continue;
    const context = compact(raw);
    if (!context) continue;
    if ([...raw.matchAll(labeledIdentity)].some((match) => phrase.includes(compact(match[1])))) return false;
    for (const clause of raw.split(/[。！？!?；;\n]|\.(?=\s|$)/u)) {
      if (!privateMarker.test(clause)) continue;
      const marked = compact(clause);
      if (words.some((word) => !inQuestion.includes(word) && marked.includes(word))) return false;
    }
    // Compare contiguous phrases without punctuation and spacing, in either language.
    const limit = /\p{Script=Han}/u.test(phrase) ? 12 : 32;
    for (let i = 0; i + limit <= phrase.length; i++) {
      const copied = phrase.slice(i, i + limit);
      if (context.includes(copied)) return false;
    }
    for (const part of raw.matchAll(/[^。！？.!?\n]+[。！？.!?]/gu)) {
      const sentence = compact(part[0]);
      if (sentence.length >= (/\p{Script=Han}/u.test(sentence) ? 7 : 20) && phrase.includes(sentence))
        return false;
    }
  }
  return true;
}

export function webSearchIntent(question: string): WebSearchIntent {
  const command = parseWebCommand(question);
  if (!command) return { kind: 'none' };
  const { text, clauses, preceding, lead, onlyWeb, left } = command;
  const right = clauses.find(
    (part) => !generic.test(part) && !/^(?:我的|具体)?(?:问题|主题|关键词|搜索词)(?:是|为|如下)$/u.test(part),
  );
  let query = topic(right && !replyInstruction.test(right) ? right : left);
  // A stand-alone audience or format request needs a subject. Require exactly one explicit subject clause.
  if (generic.test(query) && preceding.length === 2 && statedSubject.test(preceding[0])) {
    const subject = topic(preceding[0]);
    if (subject && !generic.test(subject))
      query = /初学者|入门/u.test(left) ? subject + ' 入门资料' : subject;
  }
  if (!query && capability.test(lead)) return { kind: 'none' };
  if (
    text.length > 640 ||
    contactOrLocator.test(text) ||
    credentials.test(text) ||
    privateContent.test(text) ||
    quotedPassage.test(text) ||
    unresolved.test(query) ||
    generic.test(query) ||
    [...query].length > 128 ||
    !/^[\p{L}\p{N}\p{M}\s·.#+&()《》“”_-]+$/u.test(query)
  )
    return { kind: 'needs_query' };

  return onlyWeb ? { kind: 'search', query, onlyWeb: true } : { kind: 'search', query };
}
