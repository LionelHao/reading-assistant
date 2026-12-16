import { genericShelfQuery, shelfTopicWords } from '../../domain/shelf-topic.ts';
import { discussionRequest } from '../../domain/discussion-request.ts';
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
import type { DiscussionTask, RetrievalBounds, RetrievalPlan, Scope } from '../../domain/reading.ts';
import type { DiscussionRun } from './ports.ts';

// Desktop users can address their entire personal collection explicitly. Both the
// pre-planner and the compatibility route must resolve the same source boundary.
const personalLookup =
  /(?:查(?:找|询|阅|一?下)?|搜索?|检索|翻(?:一?下)?|看看)(?:我的|我自己的|个人)(?:全部|所有)?资料|(?:从|在)(?:我的|个人)资料(?:里|中)?(?:找|查|搜|检索)|(?:search|look through) my (?:materials|sources)/iu;

const exclusive =
  /(?:只|仅|严格限于|限于)(?:仅|需(?:要)?|能|可|允许|限定在|限于?|根据|依据|基于|依照|按照|参考|使用|阅读|查阅|查询|搜索|检索|核对|查找|一下|看|在|从|去|到|查|搜|用|读|按|\s)*/gu;
const selectionSource =
  /^(?:这(?:一)?(?:段(?!时间|时期|日子|路)|句)|(?:这(?:个|一)?段|该|当前|这次|本次|所选(?:的)?|选中(?:的)?)?(?:选区|选段|选文|摘录)|(?:当前|这次|本次|这(?:一)?[段句处条])?(?:[划画]线|高亮|(?:已选中?|所选|选中)(?:的)?(?:文字|文本|段落|内容|原文|部分|句子))|此处(?:的)?原文)/u;
const documentSource =
  /^(?:书[中里]|本书|这本书|该书|本文|本篇|本页|(?:本|这(?:一)?|该|当前(?:的)?|此)(?:[章节页]|小节)|(?:当前|这份|这篇|该|此)(?:的)?(?:资料|文档|文章|原文))/u;
const shelfSource = /^(?:书架|已导入(?:的)?(?:书籍|资料|文档)?|馆藏)/u;
const projectSource =
  /^(?:(?:这个|本)?项目(?:中|里)?(?:的)?(?:笔记|知识库|资料|记录)?|知识库|dev[- ]?brain)/iu;

const sourceLabel = /(?:项目)?知识库|dev[- ]?brain|书架|资料库|资料/iu;
const personalVaultPrefix = /我(?:现在|目前)?的?(?:个人的?)?(?=\s*(?:项目)?知识库)/u;
const leadingVaultPrefix = new RegExp('^' + personalVaultPrefix.source, 'u');
const sourceTarget = new RegExp(
  String.raw`(?:${personalVaultPrefix.source}|(?:我的|我自己的|个人的?)(?:全部|所有)?)?\s*(${sourceLabel.source})(?:\s*(?:和|与|以及|及|、)\s*(?:我的)?(${sourceLabel.source}))?`,
  'giu',
);
const directsLookup = /(?:查(?:找|询|阅|看)?|搜(?:索)?|检索|看看?|翻翻?)(?:一?下)?\s*$/u;
const asksContents =
  /^\s*(?:里(?:面)?|中|内|上)\s*(?:请|帮我|替我|给我|麻烦你?|再|先|也|\s)*(?:有没有|有无|是否有|能否找到|找(?!不到)|查|搜|检索|核实)/u;
const asksProjectCount =
  /^\s*(?:里(?:面)?|中|内)(?:目前|现在|一共|总共|收录了?|有|的|共|\s)*(?:(?:多少个?|哪些|哪几个)项目|几个项目(?=\s*(?:[?]|$|[,，](?:分别|各自))))/u;
const deniesLookup =
  /(?:不要|不用|无需|不必|不许|禁止|别|请勿|不)(?:再|帮我|替我|给我|去|到|在|从|查找|查询|查阅|搜索|检索|参考|查看|看看|看|查|搜|用|找|一?下|\s)*$/u;

const quotedText =
  /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|`[^`]*(?:`|$)/gu;

export function localCommands(question: string) {
  // Keep the title marker for named-book routing, but ignore instructions inside a title.
  const commands = question
    .normalize('NFKC')
    .replace(quotedText, ' ')
    .replace(/(?<!\p{Script=Latin})'[^'\n]+'(?!\p{Script=Latin})/gu, ' ')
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
      /(?:去|到|在|从)\s*$/u.test(before) &&
      /^\s*(?:里(?:面)?|中|内|上)?(?:去|再)?(?:寻找|找(?!不到)|查|搜|检索)/u.test(after);
    const action = directsLookup.exec(before);
    // “上网查知识库的定义” names a public subject. A separate local command can still request both.
    if (
      action &&
      /(?:联网|上网|网上|网络上|网页上)(?:帮我|去|再|也|分别|\s)*$/u.test(before.slice(0, action.index))
    )
      continue;
    const projectCount = /知识库$/u.test(match[1]) && asksProjectCount.test(after);
    if (!denied && !action && !asksContents.test(after) && !prepCommand && !projectCount) continue;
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

// “这种观点” refers to the selected idea unless the reader names a
// different antecedent. It does not authorize reading the surrounding page.
function referencesShelfIdea(question: string, scope: Scope) {
  if (scope !== 'other' && scope !== 'shelf') return false;
  const text = localCommands(question);
  if (
    discardsOrigin(text) ||
    /(?:刚才|上次|上(?:一)?轮|之前|前面|你(?:说|提)|讨论中).{0,18}(?:这|该|此)/u.test(text)
  )
    return false;
  const reference =
    /(?:这(?:一)?(?:种|个|类|条|样的)?|此|该)(?:观点|看法|主张|论点|说法|思想|见解|立场|想法)|(?<=(?:有|提过|支持|表达过|提出过|也有|找找))(?:相似|类似|相近)的?(?:观点|看法|主张|说法)/u.exec(
      text,
    );
  if (
    !reference ||
    /(?:忽略|跳过|排除|不要|不用|别|勿)(?:再|参考|根据|找|查|用|看|这(?:种|个))?\s*$/u.test(
      text.slice(0, reference.index),
    )
  )
    return false;
  return /书|文章|资料|读物|著作/u.test(text);
}

export function shelfIdeaLookup(run: DiscussionRun, bounds: RetrievalBounds) {
  return Boolean(
    run.companions &&
    !bounds.allowWeb &&
    !bounds.onlyWeb &&
    referencesShelfIdea(run.turn.question, bounds.scope),
  );
}

export function selectionIsLookupTopic(question: string, scope: Scope): boolean {
  if (scope === 'selection' || scope === 'current') return false;
  const reference =
    /这(?:一)?(?:段(?!时间|时期|日子|路)|句)|(?:当前|这个|上述)?(?:选区|选段|选文)|(?:已选中?|选中|所选|[划画]线|高亮)(?:的)?(?:文字|文本|段落|内容|原文|部分|句子)|(?:这处|这条|当前)(?:[划画]线|高亮)|(?:[划画]线|高亮)(?=相[似近]|有关|相关|接近)|\b(?:this (?:passage|excerpt)|selected (?:text|passage))\b/iu;
  const text = localCommands(question);
  const match = reference.exec(text);
  if (!match) return false;
  return !/(?:忽略|跳过|排除|(?:不要|不用|无需|别|勿)(?:使用|根据|依据|参考|结合|用|看)?)\s*$/u.test(
    text.slice(0, match.index),
  );
}

export function positiveLocalScope(text: string): Scope | null {
  const targets = [];
  for (const clause of text.matchAll(exclusive)) {
    if (/(?:不要|不用|无需|不必|别|请勿|(?<!能)不能|不)(?:再|是)?\s*$/u.test(text.slice(0, clause.index)))
      continue;
    const rest = text.slice(clause.index + clause[0].length);
    const target = rest
      .replace(leadingVaultPrefix, '')
      .trimStart()
      .replace(/^(?:我(?:们)?的|自己(?:的)?|个人(?:的)?|本机的?)/u, '');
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

/** Only the reader can request a catalogue. A planner's search terms never trigger it. */
export function requestsProjectInventory(question: string) {
  const text = localCommands(question);
  return (
    explicitLocalScope(question) === 'projects' &&
    !isInterviewLookup(text) &&
    !/(?:不要|不用|无需|不必|别|勿)(?:再|去)?(?:列出|统计|盘点|查阅|查看|查|看)(?:所有|全部|各个|这些)?项目/u.test(
      text,
    ) &&
    /(?:多少个?|几个|哪些|所有|全部|各个|这些)项目(?!文档|记录|资料|笔记|成员|文件)|项目(?:清单|列表|总数|数量|分别|各自)|项目(?:一共|总共)?有(?:几个|多少个?|哪些)(?=\s*(?:[?，,。!]|$))/u.test(
      text,
    )
  );
}

// A request to select a project needs both evidence and a judgment.
// This signal can constrain delivery, never grant access to a corpus.
export function requestsProjectAdvice(question: string) {
  const text = localCommands(question);
  return (
    requestsProjectInventory(question) &&
    !discussionRequest(text).declined &&
    !/(?:不要|不用|无需|不必|别|勿).{0,6}(?:推荐|选择|评价|建议)/u.test(text) &&
    /哪(?:一?个|些)项目(?:更|最|比较|现在|还|会|能|可以|应该|最能|最值得){0,3}(?:适合|值得|优先|改进|提升|应用|.{0,10}(?:用上|采纳|按照|借鉴|套用|参考|运用|遵循).{0,8}(?:原则|建议|方法|思路))|(?:推荐|选出).{0,12}项目/u.test(
      text,
    )
  );
}

export function desktopScope(question: string) {
  return explicitLocalScope(question) ?? ReadingRAG.scope(localCommands(question));
}

export function limitsHistory(question: string) {
  return explicitLocalScope(question) !== null;
}

const discardOrigin =
  /(?:忽略|跳过|排除|撇开|不含|(?:不要|不用|无需|不必|别|勿|不)(?:再|去|使用|根据|依据|参考|结合|引用|考虑|用|看|查|读)*)\s*/gu;

function discardsOrigin(text: string) {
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

export function excludesShelfOrigin(run: DiscussionRun, scope: Scope) {
  if (!run.companions || (scope !== 'shelf' && scope !== 'other')) return false;
  return discardsOrigin(localCommands(run.turn.question));
}

// “另一本” can restrict the search corpus while the reader is still discussing
// the highlighted passage. Planner-generated terms never confer citation rights.
export function comparesSelection(run: DiscussionRun, scope: Scope) {
  if (
    !run.companions ||
    run.anchor.scope !== 'selection' ||
    !run.anchor.text.trim() ||
    !['other', 'shelf', 'projects'].includes(scope)
  )
    return false;
  const text = localCommands(run.turn.question);
  if (discardsOrigin(text)) return false;
  if (scope === 'projects') {
    return (
      requestsProjectInventory(run.turn.question) &&
      !positiveLocalScope(text) &&
      !ReadingRAG.explicitScope(text) &&
      selectionIsLookupTopic(text, scope) &&
      /(?:理解|解读|解释|分析|结合|应用)(?:一下)?(?:这段|这一段|这句|选段|划线|这处划线)|(?:这段|这句|选段|划线).{0,12}(?:用在|应用|适用|启发)/u.test(
        text,
      )
    );
  }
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
  const reference = selectionIsLookupTopic(text, scope) || referencesShelfIdea(text, scope);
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
  if (!run.companions || bounds.onlyWeb || bounds.allowWeb) return false;
  const question = localCommands(run.turn.question);
  const request = discussionRequest(question);
  if (request.declined || request.check) return false;
  // A locked scope can only support direct discussion of an already
  // available selection. A literal lookup in that selection needs evidence.
  if (
    bounds.locked &&
    (bounds.scope !== 'selection' ||
      !bounds.omitHistory ||
      run.anchor.scope !== 'selection' ||
      !run.anchor.text.trim() ||
      !request.selectionDiscussion)
  )
    return false;
  const verification = factCheckScope(question);
  // A document-only restriction can also mean “只看选区”. Its presence
  // alone does not request verification, but an explicit check still does.
  if (
    (verification && !(verification === 'document' && bounds.scope === 'selection')) ||
    isBookOverview(question) ||
    isInterviewLookup(question)
  )
    return false;
  if (/原话/u.test(question) && !/(?:第.{1,6}轮|刚才|之前|讨论|前面)/u.test(question)) return false;
  return !/原文|(?:书|作者).{0,8}原话/u.test(question);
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

/** Read boundaries established before planning. Model-generated terms are
 * never used to decide which private inputs the planner may see. */
export function planningAccess(run: DiscussionRun, bounds: RetrievalBounds, question = run.turn.question) {
  const { scope, locked, allowWeb, onlyWeb } = bounds;
  const origin = !onlyWeb && (!locked || scope === 'current' || scope === 'selection');
  const commands = localCommands(run.turn.question);
  const excluded = discardsOrigin(commands);
  const request = discussionRequest(commands);
  let selection: DiscussionTask['selection'] = 'none';
  if (!onlyWeb && !excluded && run.anchor.text.trim()) {
    if (origin || (!allowWeb && comparesSelection(run, scope))) selection = 'evidence';
    else if (
      selectionIsLookupTopic(question, scope) ||
      (run.anchor.scope === 'selection' && shelfIdeaLookup(run, bounds))
    )
      selection = 'topic';
  }
  return {
    selection,
    inventory: scope === 'projects' && locked && !onlyWeb && requestsProjectInventory(run.turn.question),
    direct:
      !onlyWeb && !allowWeb && !request.check && !request.declined && (!locked || scope === 'selection'),
  };
}

// Intersect the model's declared task with capabilities once. The resulting
// plan is the only source of semantic choices for retrieval and delivery.
function echoesSelection(value: string, run: DiscussionRun) {
  const normalize = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '');
  const selected = normalize(run.anchor.text.slice(0, 1600));
  return Boolean(selected && normalize(value).includes(selected));
}

function bindTask(run: DiscussionRun, bounds: RetrievalBounds, scope: Scope, task: DiscussionTask) {
  const allowed = planningAccess(run, bounds);
  const operation =
    task.operation === 'inventory' && (!allowed.inventory || scope !== 'projects')
      ? 'search'
      : task.operation;
  const selection =
    allowed.selection === 'none'
      ? 'none'
      : scope === 'selection'
        ? 'evidence'
        : task.selection === 'evidence'
          ? allowed.selection
          : task.selection;
  const { material, requiresJudgment } = task;
  return {
    operation,
    selection,
    requiresJudgment,
    ...(material && { material }),
    ...(selection === 'topic' &&
      task.subject &&
      !echoesSelection(task.subject, run) && { subject: task.subject }),
  } satisfies DiscussionTask;
}

export async function interpretQuestion(run: DiscussionRun) {
  const bounds = retrievalBounds(run);
  const stop = (message: string) => ({
    retrievalPlan: { scope: bounds.scope, queries: [], clarification: message },
    webIntent: { kind: 'none' } as const,
  });
  if (bounds.locked && bounds.scope === 'selection' && !run.anchor.text.trim())
    return stop('请先选中要查阅的段落，或说明要查哪份资料。');
  if (bounds.allowWeb && !(await run.publicWeb?.enabled())) {
    return stop('桌面联网搜索已关闭。可以在设置中开启后再问。');
  }
  run.signal.throwIfAborted();
  const approved = run.companions?.approvedQuery;
  if (approved !== undefined || run.turn.action === 'web') {
    if (!bounds.allowWeb || !bounds.onlyWeb || !approved) return stop('本轮没有获得可用的联网授权。');
    const context = publicQueryGuards(run.item.title, run.anchor.text, run.history, run.turn, run.companions);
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
  const discussion = plan.task
    ? plan.discussion
    : permitsDiscussion(run, bounds)
      ? plan.discussion
      : undefined;
  if (plan.discussion === 'reflect' && (!discussion || plan.queries.length))
    throw new Error('当前问题需要按授权范围查证，不能将检索计划改为直接讨论。');
  const proposed = bounds.locked ? bounds.scope : plan.scope;
  const scope = narrowScope(proposed, automaticSources(run));
  const task = plan.task && bindTask(run, bounds, scope, plan.task);
  if (task?.operation === 'direct' && (!planningAccess(run, bounds).direct || plan.queries.length))
    throw new Error('本轮需要先查阅获准资料。');
  if (task && scope === 'selection' && task.selection === 'none' && task.operation !== 'direct')
    return stop('本轮没有可用的选段，请选择要讨论的原文。');
  if ((scope === 'selection' || scope === 'current') && excludesShelfOrigin(run, proposed))
    return stop('本轮已排除当前原文，未找到可用的其他资料范围。请指定要查阅的书。');
  if (proposed === 'selection' && !run.anchor.text.trim() && discussion !== 'reflect')
    return stop('请先选中要查阅的段落，或说明要查哪份资料。');
  const planned: RetrievalPlan['queries'] = subject
    ? [{ aspect: subject, localQuery: subject }]
    : plan.queries;
  const idea = !task && shelfIdeaLookup(run, bounds) && (scope === 'other' || scope === 'shelf');
  const topic = idea && run.anchor.scope === 'selection' ? shelfTopicWords(run.anchor.text) : [];
  if (idea && !topic.length && planned.some((q) => genericShelfQuery(q.localQuery)))
    return stop('请选中要查找的观点，或在问题里写明具体观点。');
  const queries = planned.map(({ aspect, localQuery, webQuery }, index) => ({
    aspect:
      task && task.selection !== 'evidence' && echoesSelection(aspect, run)
        ? (task.subject ?? (echoesSelection(localQuery, run) ? '第 ' + (index + 1) + ' 项' : localQuery))
        : aspect,
    localQuery: topic.length && genericShelfQuery(localQuery) ? topic.join(' ').slice(0, 256) : localQuery,
    ...(bounds.allowWeb && webQuery && { webQuery }),
  }));
  const retrievalPlan: RetrievalPlan = {
    scope,
    queries,
    ...(task && { task }),
    ...(task?.selection === 'topic' &&
      !bounds.onlyWeb && {
        lookupTopic: task.subject ? [task.subject] : queries.map((q) => q.aspect),
      }),
    ...(run.companions && plan.goal && { goal: plan.goal }),
    ...(discussion && { discussion }),
    ...(localQuestion && { localQuestion }),
    ...(topic.length && !comparesSelection(run, scope) && { lookupTopic: topic }),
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
