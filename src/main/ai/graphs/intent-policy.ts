import ReadingRAG from '../../../shared/reading-rag.cjs';
import { localSubject, withoutWebRequest } from '../../domain/local-priority.ts';
import { isInterviewLookup } from '../../domain/interview.ts';
import { narrowScope } from '../../domain/companion-context.ts';
import { publicQueryGuards } from '../../domain/companion-turn.ts';
import { factCheckScope, isBookOverview } from '../../domain/evidence.ts';
import {
  isSafePublicQuery,
  maySuggestWeb,
  normalizeLocalConstraints,
  webSearchPermission,
  type WebSearchIntent,
} from '../../domain/web-intent.ts';
import type { RetrievalBounds, RetrievalPlan, Scope } from '../../domain/reading.ts';
import type { DiscussionRun } from './ports.ts';

// Desktop users can address their entire personal collection explicitly. Both the
// pre-planner and the compatibility route must resolve the same source boundary.
const personalLookup =
  /(?:查(?:找|询|阅|一?下)?|搜索?|检索|翻(?:一?下)?|看看)(?:我的|我自己的|个人)(?:全部|所有)?资料|(?:从|在)(?:我的|个人)资料(?:里|中)?(?:找|查|搜|检索)|(?:search|look through) my (?:materials|sources)/iu;

const exclusive =
  /(?:只|仅|严格限于|限于)(?:仅|能|可|允许|限定在|限于?|根据|依据|基于|依照|按照|参考|使用|查阅|查询|搜索|检索|核对|查找|一下|看|在|从|去|到|查|搜|用|读|按|\s)*/gu;
const selectionSource =
  /^(?:这(?:一)?(?:段(?:话|文字|原文|内容|文本|书摘|落|里|中|内)|句话)|(?:这(?:个|一)?段|该|当前|这次|本次|所选(?:的)?|选中(?:的)?)?(?:选区|选段|选文|摘录)|(?:当前|这次|本次|这(?:一)?[段句处])?(?:已选中?|所选|选中|[划画]线|高亮)(?:的)?(?:文字|文本|段落|内容|原文|部分|句子)|此处(?:的)?原文)/u;
const documentSource =
  /^(?:书[中里]|本书|这本书|该书|本文|本篇|本页|(?:本|这(?:一)?|该|当前(?:的)?|此)(?:[章节页]|小节)|(?:当前|这份|这篇|该|此)(?:的)?(?:资料|文档|文章|原文))/u;
const shelfSource = /^(?:书架|已导入(?:的)?(?:书籍|资料|文档)?|馆藏)/u;
const projectSource =
  /^(?:(?:这个|本)?项目(?:中|里)?(?:的)?(?:笔记|知识库|资料|记录)?|知识库|dev[- ]?brain)/iu;

const sourceLabel = /(?:项目)?知识库|dev[- ]?brain|书架|资料库|资料/iu;
const sourceTarget = new RegExp(
  String.raw`(?:(?:我的|我自己的|个人的?)(?:全部|所有)?)?\s*(${sourceLabel.source})(?:\s*(?:和|与|以及|及|、)\s*(?:我的)?(${sourceLabel.source}))?`,
  'giu',
);
const directsLookup = /(?:查(?:找|询|阅|看)?|搜(?:索)?|检索|看看?|翻翻?)(?:一?下)?\s*$/u;
const asksContents =
  /^\s*(?:里(?:面)?|中|内|上)\s*(?:请|帮我|替我|给我|麻烦你?|再|先|也|\s)*(?:有没有|有无|是否有|能否找到|找(?!不到)|查|搜|检索|核实)/u;
const deniesLookup =
  /(?:不要|不用|无需|不必|不许|禁止|别|请勿|不)(?:再|去|到|在|从|查找|查询|查阅|搜索|检索|参考|查看|看看|看|查|搜|用|找|一?下|\s)*$/u;

const quotedText =
  /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|`[^`]*(?:`|$)/gu;

function localCommands(question: string) {
  // Keep the title marker for named-book routing, but ignore instructions inside a title.
  const commands = question
    .normalize('NFKC')
    .replace(quotedText, ' ')
    .replace(/《[^》]+》/gu, '《书名》');
  return normalizeLocalConstraints(commands);
}

function collectionScope(text: string, explicit: Scope | null): Scope | null {
  const requested = new Set<'shelf' | 'projects'>();
  const excluded = new Set<'shelf' | 'projects'>();
  for (const match of text.matchAll(sourceTarget)) {
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    if (/(?:当前|这[篇本份]|那[篇本份]|该|本篇)(?:的)?\s*$/u.test(before)) continue;
    const denied = deniesLookup.test(before);
    const prepCommand =
      /(?:去|到|在|从)\s*$/u.test(before) && /^\s*(?:里|中|内|上)?(?:找|查|搜|检索)/u.test(after);
    const action = directsLookup.exec(before);
    // “上网查知识库的定义” names a public subject. A separate local command can still request both.
    if (
      action &&
      /(?:联网|上网|网上|网络上|网页上)(?:帮我|去|再|也|分别|\s)*$/u.test(before.slice(0, action.index))
    )
      continue;
    if (!denied && !action && !asksContents.test(after) && !prepCommand) continue;
    // Bare “查资料” can refer to the current document. The locative “资料里” names the collection.
    if (match[0].trim() === '资料' && !/^\s*[里中内]/u.test(after)) continue;
    for (const label of match.slice(1).filter(Boolean)) {
      const target = denied ? excluded : requested;
      if (/资料/u.test(label) || label === '书架') target.add('shelf');
      if (label !== '书架') target.add('projects');
    }
  }
  if (explicit === 'selection' || (explicit === 'current' && !excluded.size)) return explicit;
  if (explicit && explicit !== 'current') {
    requested.clear();
    if (explicit !== 'projects') requested.add('shelf');
    if (explicit === 'projects' || explicit === 'all') requested.add('projects');
  }
  if (excluded.size || requested.size) {
    for (const source of excluded) requested.delete(source);
    if (requested.size === 2) return 'all';
    if (requested.has('projects')) return 'projects';
    if (requested.has('shelf'))
      return explicit === 'other' || (!explicit && ReadingRAG.scope(text) === 'other') ? 'other' : 'shelf';
    return 'current';
  }
  return explicit;
}

export function selectionIsLookupTopic(question: string, scope: Scope): boolean {
  if (scope === 'selection' || scope === 'current') return false;
  const reference =
    /这(?:一)?(?:段(?:话|文字|内容|原文|书摘)?|句话)|(?:当前|这个|上述)?(?:选区|选段|选文)|(?:已选中?|选中|所选|[划画]线|高亮)(?:的)?(?:文字|文本|段落|内容|原文|部分|句子)|\b(?:this (?:passage|excerpt)|selected (?:text|passage))\b/iu;
  const text = question.replace(quotedText, ' ');
  const match = reference.exec(text);
  if (!match) return false;
  return !/(?:忽略|跳过|排除|(?:不要|不用|无需|别|勿)(?:使用|根据|依据|参考|结合|用|看)?)\s*$/u.test(
    text.slice(0, match.index),
  );
}

function positiveLocalScope(text: string): Scope | null {
  const targets = [];
  for (const clause of text.matchAll(exclusive)) {
    if (/(?:不要|不用|无需|不必|别|请勿|不)\s*$/u.test(text.slice(0, clause.index))) continue;
    const rest = text.slice(clause.index + clause[0].length);
    const target = rest.replace(/^(?:我(?:们)?的|自己(?:的)?|个人(?:的)?|本机的?)/u, '');
    if (selectionSource.test(target)) return 'selection';
    targets.push({ rest, target });
  }
  // Narrow instructions can follow a broader request. Apply them before collection keywords.
  if (targets.some(({ target }) => documentSource.test(target))) return 'current';
  for (const { rest, target } of targets) {
    if (/^(?:(?:我的|我自己的|个人)(?:全部|所有)?资料|资料库|资料[里中内])/u.test(rest)) return 'all';
    if (/^(?:其[他它]|别的|另[外一])(?:的)?(?:书|文章|资料)/u.test(target)) return 'other';
    if (/^《[^》]+》/u.test(target)) return 'shelf';
    const label = shelfSource.exec(target) ?? projectSource.exec(target);
    if (label) {
      const shelf = shelfSource.test(target);
      const companion = /^(?:\s*[和与及、]\s*)(?:我的)?(.*)/u.exec(target.slice(label[0].length));
      if (companion && (shelf ? projectSource : shelfSource).test(companion[1])) return 'all';
      if (shelf) return ReadingRAG.scope(text) === 'other' ? 'other' : 'shelf';
      return 'projects';
    }
    if (/^本地(?:的)?(?:资料|来源|材料|文档)/u.test(target)) return ReadingRAG.scope(text);
  }
  return null;
}

export function explicitLocalScope(question: string): Scope | null {
  const text = localCommands(question);
  const positive = positiveLocalScope(text);
  if (positive === 'selection' || positive === 'current') return positive;
  const shared = ReadingRAG.explicitScope(text);
  if (shared === 'selection') return shared;
  const scope = collectionScope(text, positive ?? (shared ? ReadingRAG.scope(text) : null));
  if (scope) return scope;
  const personal = personalLookup.exec(text);
  return personal && !/(?:不要|不用|无需|别|禁止|do not |don't )$/iu.test(text.slice(0, personal.index))
    ? 'all'
    : null;
}

export function desktopScope(question: string) {
  return explicitLocalScope(question) ?? ReadingRAG.scope(localCommands(question));
}

export function limitsHistory(question: string) {
  return explicitLocalScope(question) !== null;
}

const discardOrigin =
  /(?:忽略|跳过|排除|撇开|不含|(?:不要|不用|无需|不必|别|勿|不)(?:再|去|使用|根据|依据|参考|结合|引用|考虑|用|看|查|读)*)\s*/gu;

export function excludesShelfOrigin(run: DiscussionRun, scope: Scope) {
  if (!run.companions || (scope !== 'shelf' && scope !== 'other')) return false;
  const text = localCommands(run.turn.question);
  for (const command of text.matchAll(discardOrigin)) {
    const target = text.slice(command.index + command[0].length);
    if (
      documentSource.test(target) ||
      selectionSource.test(target) ||
      /^(?:这(?:一)?段|当前的?书|(?:(?:这次|这处|该|原|当前|本次|我的|所选|选中)的?)?(?:原文|选区|选段|选文|[划画]线|高亮))/u.test(
        target,
      )
    )
      return true;
  }
  return /\b(?:ignore|exclude|skip|do not use|don't use) (?:the )?(?:current |selected |this )?(?:book|passage|selection|highlight|text)\b/iu.test(
    text,
  );
}

// “另一本” can restrict the search corpus while the reader is still discussing
// the highlighted passage. Planner-generated terms never confer citation rights.
export function comparesSelection(run: DiscussionRun, scope: Scope) {
  if (
    !run.companions ||
    run.anchor.scope !== 'selection' ||
    !run.anchor.text.trim() ||
    (scope !== 'other' && scope !== 'shelf') ||
    excludesShelfOrigin(run, scope)
  )
    return false;
  const text = localCommands(run.turn.question);
  if (
    positiveLocalScope(text) ||
    ReadingRAG.explicitScope(text) ||
    /(?:只|仅|限于).{0,6}另(?:外|一)[本篇份]|\b(?:only|solely) (?:use |search )?(?:the )?other (?:books|articles)\b/iu.test(
      text,
    ) ||
    isInterviewLookup(text) ||
    factCheckScope(text) ||
    automaticSources(run)?.shelf === false ||
    /(?:不要|不用|无需|不必|别|勿|不)(?:再|做|作|进行)?(?:比较|对照|对比|类比|联想)/u.test(text)
  )
    return false;
  // A lookup "找和这段相关的材料" takes a topic, not a second citable source.
  const reference = selectionIsLookupTopic(text, scope);
  if (
    (reference || /这|此处|眼前|两件事|两处|划线|高亮|读到/u.test(text)) &&
    /比较(?!有|好|难)|对照(?!实验)|对比|比一比|类比|互证|联系起来|连起来|跨书|联想|参照|照一照|对一对|(?:解释|理解|读懂|重读|读一读)(?:一下)?(?:这|选段|划线)|\b(?:compare|contrast|analogy)\b/iu.test(
      text,
    )
  )
    return true;
  return (
    !reference &&
    /这|此处|眼前|我/u.test(text) &&
    /借|例子|举例|隔行|解释|理解|说明|说清|读法|(?:别的|不同|其他)(?:行[业当]|领域)/u.test(text)
  );
}

const currentRequest =
  /(?:在|从|依据|根据|查阅|查询|查找|检索|搜索)(?:这本书|本书|本文|本章|这章|当前(?:文档|资料|文章|章节))|(?:这本书|本书|本文|这篇文章|本章|这章|当前(?:文档|资料|文章|章节))(?:里|中|内)/u;

/** Preferences limit proactive retrieval. A request for a specific local source
 * still goes through the original host scope and device-level permissions. */
export function automaticSources(run: DiscussionRun) {
  if (!run.companions) return;
  const text = localCommands(run.turn.question);
  const explicit = explicitLocalScope(run.turn.question);
  if (explicit && explicit !== 'current') return;
  const sources = run.companions.preferences.sources;
  if (positiveLocalScope(text) === 'current' || currentRequest.test(text))
    return { ...sources, current: true };
  if (
    !explicit &&
    (/《[^》]+》/u.test(text) ||
      /(?:查阅|查询|检索|查找|找找|搜索|看看).{0,8}(?:其他|另外|别的)(?:书|文章|资料)/u.test(text))
  )
    return { ...sources, shelf: true };
  return sources;
}

export function permitsDiscussion(run: DiscussionRun, bounds: RetrievalBounds) {
  if (!run.companions || bounds.locked || bounds.onlyWeb || bounds.allowWeb) return false;
  const question = localCommands(run.turn.question);
  if (factCheckScope(question) || isBookOverview(question) || isInterviewLookup(question)) return false;
  if (/原话/u.test(question) && !/(?:第.{1,6}轮|刚才|之前|讨论|前面)/u.test(question)) return false;
  return !/核对|查证|验证|求证|证实|考证|查一下|查找|查询|查阅|检索|搜索|逐字|原题|原文|出处|页码|哪一?页|哪一?章|引文|引用|作者.{0,8}(?:说|提到|认为|指出)|(?:书|作者).{0,8}原话|(?:给出|提供).{0,8}(?:证据|依据)|\b(?:verify|fact[- ]?check|cite|citation|search|quote|which page)\b/iu.test(
    question,
  );
}

/** A planner may interpret an unspecified scope, but the host owns each permission. */
export function retrievalBounds(run: DiscussionRun): RetrievalBounds {
  const question = run.turn.question;
  const pilot = run.item.id === run.selectionOnlyDocument;
  const explicit = explicitLocalScope(question);
  if (run.companions?.approvedQuery !== undefined || run.turn.action === 'web') {
    const permitted = Boolean(
      !pilot &&
      run.publicWeb &&
      explicit === null &&
      maySuggestWeb(question) &&
      run.turn.action === 'web' &&
      run.companions?.approvedQuery?.trim() &&
      run.companions.originalQuestion === question,
    );
    return {
      scope: pilot ? 'selection' : (explicit ?? 'current'),
      locked: true,
      omitHistory: true,
      onlyWeb: permitted,
      allowWeb: permitted,
    };
  }
  const web =
    run.turn.action === 'invite' ? { requested: false, onlyWeb: false } : webSearchPermission(question);
  const commands = localCommands(question);
  const positiveOnly = positiveLocalScope(commands);
  // A positive local-only instruction wins. A bare exclusion such as "不要查书架" can coexist with web-only.
  const onlyWeb = Boolean(!pilot && run.publicWeb && web.requested && web.onlyWeb && !positiveOnly);
  const localOnly = positiveOnly ?? ReadingRAG.explicitScope(commands);
  const named = /《[^》]+》/u.test(commands);
  const explicitCurrent = currentRequest.test(commands);
  // Public searches may resolve references from current context, but the planner cannot add a private corpus.
  const publicRequest = web.requested && explicit === null;
  const fallback = publicRequest ? 'current' : ReadingRAG.scope(commands);
  const interview =
    !publicRequest && !named && !explicitCurrent && fallback === 'current' && isInterviewLookup(commands);
  const requested = pilot ? 'selection' : (explicit ?? (interview ? 'all' : fallback));
  const discarded = excludesShelfOrigin(run, requested);
  const scope = discarded ? 'other' : requested;
  const omitHistory = pilot || onlyWeb || explicit !== null || discarded;
  const excludedOrigin =
    scope === 'other' && /其[他它]|别的|另外|另一本|other (?:books|articles)/iu.test(question);
  return {
    scope,
    locked: omitHistory || named || excludedOrigin || explicitCurrent || publicRequest || interview,
    onlyWeb,
    omitHistory,
    allowWeb: Boolean(run.publicWeb && !pilot && web.requested && (onlyWeb || !localOnly)),
  };
}

function prioritizedQuestion(question: string, bounds: RetrievalBounds) {
  if (
    !bounds.locked ||
    bounds.allowWeb ||
    bounds.onlyWeb ||
    !['projects', 'shelf', 'all'].includes(bounds.scope)
  )
    return;
  if (positiveLocalScope(localCommands(question)) !== bounds.scope) return;
  const local = withoutWebRequest(question);
  // Never use text editing to establish a new source permission.
  return local &&
    positiveLocalScope(localCommands(local)) === bounds.scope &&
    explicitLocalScope(local) === bounds.scope
    ? local
    : undefined;
}

export async function interpretQuestion(run: DiscussionRun) {
  const bounds = retrievalBounds(run);
  const stop = (message: string) => ({
    retrievalPlan: { scope: bounds.scope, queries: [], clarification: message },
    webIntent: { kind: 'none' } as const,
  });
  if (bounds.allowWeb && !(await run.publicWeb?.enabled())) {
    return stop('桌面联网搜索已关闭。可以在设置中开启后再问。');
  }
  run.signal.throwIfAborted();
  const approved = run.companions?.approvedQuery;
  if (approved !== undefined || run.turn.action === 'web') {
    if (!bounds.allowWeb || !bounds.onlyWeb || !approved) return stop('本轮没有获得可用的联网授权。');
    const context = publicQueryGuards(run.item.title, run.anchor.text, run.history, run.turn);
    if (!isSafePublicQuery(approved, context, run.turn.question))
      return stop('请给出本轮可以公开搜索的关键词。');
    // The host already validated and consumed this one action. Planning again
    // could replace the reader-approved keywords or expand a single lookup.
    const retrievalPlan: RetrievalPlan = {
      scope: bounds.scope,
      queries: [{ aspect: run.turn.question, localQuery: approved, webQuery: approved }],
    };
    run.tracing.event('reading.intent', { scope: bounds.scope, queryCount: 1, externalAllowed: true });
    return { retrievalPlan, webIntent: { kind: 'search' as const, query: approved, onlyWeb: true as const } };
  }
  if (!run.planIntent) throw new Error('缺少意图规划模型。');
  run.progress('正在结合问题和上下文确定资料范围与检索词…');
  const localQuestion = prioritizedQuestion(run.turn.question, bounds);
  const plan = await run.planIntent(run, bounds, localQuestion);
  run.signal.throwIfAborted();
  const subject = localQuestion && plan.clarification ? localSubject(localQuestion) : undefined;
  if (plan.clarification && !subject) return stop(plan.clarification);
  const discussion = permitsDiscussion(run, bounds) ? plan.discussion : undefined;
  if (plan.discussion === 'reflect' && (!discussion || plan.queries.length))
    throw new Error('当前问题需要按授权范围查证，不能将检索计划改为直接讨论。');
  const proposed = bounds.locked ? bounds.scope : plan.scope;
  const scope = narrowScope(proposed, automaticSources(run));
  if ((scope === 'selection' || scope === 'current') && excludesShelfOrigin(run, proposed))
    return stop('本轮已排除当前原文，未找到可用的其他资料范围。请指定要查阅的书。');
  if (proposed === 'selection' && !run.anchor.text.trim() && discussion !== 'reflect')
    return stop('请先选中要查阅的段落，或说明要查哪份资料。');
  const planned: RetrievalPlan['queries'] = subject
    ? [{ aspect: subject, localQuery: subject }]
    : plan.queries;
  const queries = planned.map(({ aspect, localQuery, webQuery }) => ({
    aspect,
    localQuery,
    ...(bounds.allowWeb && webQuery && { webQuery }),
  }));
  const retrievalPlan: RetrievalPlan = {
    scope,
    queries,
    ...(discussion && { discussion }),
    ...(localQuestion && { localQuestion }),
  };
  const firstWebQuery = queries.find((q) => q.webQuery)?.webQuery;
  if (bounds.allowWeb && !firstWebQuery) return stop('请说明你想在网上查证的公开主题。');
  const webIntent: WebSearchIntent = firstWebQuery
    ? { kind: 'search', query: firstWebQuery, ...(bounds.onlyWeb && { onlyWeb: true }) }
    : { kind: 'none' };
  run.tracing.event('reading.intent', {
    scope,
    queryCount: queries.length,
    externalAllowed: bounds.allowWeb,
  });
  return { retrievalPlan, webIntent };
}
