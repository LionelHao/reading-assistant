import { type WritingSource, writingSources } from './writing.ts';

type Access = { sources: WritingSource[]; selectionOnly: boolean };

const quoted =
  /^(?:[ \t]*>.*)$|```[\s\S]*?(?:```|$)|“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|`[^`]*(?:`|$)|(?<!\p{Script=Latin})'[^'\n]+'(?!\p{Script=Latin})/gmu;
const sustained =
  /(?:从现在(?:开始|起)|从这轮起|往后|接下来|后面|之后|以后|今后|后续|每次|一直|始终|整场|本场|(?:整篇|这篇)(?:文章|作品|稿子)?(?:都|里|中|写作期间)|写作期间|整个写作过程|^本篇都)/u;
const reset =
  /^(?:请你?|帮我|麻烦你?|现在|先|可以|本轮|这次)*(?:解除|取消|清除|移除)(?:之前|此前|原来|刚才|所有|全部|的|查阅|来源|检索|范围|写作)*限制(?:吧|了)?$|^(?:请你?|帮我|现在)*(?:恢复|重置)(?:默认|原来)(?:的)?(?:查阅|检索|来源)?范围(?:吧|了)?$/u;
const cue =
  /(?:只|仅仅?|限于|限定在)|(?:排除|禁用|禁止|跳过|忽略|不准|不必|不用|不许|无需|不再|不要|不得|不想|不能|不|勿|别)/gu;
const verbs =
  /^(?:再|先|能|可以?|需(?:要)?|允许|限制在|限于?|限定在|讨论|分析|聊聊?|谈谈?|就|针对|围绕|依照|根据|依据|按照|基于|参考|参阅|借鉴|访问|读取|浏览|调用|阅读|使用|采用|引入|引用|查看|查找|查阅|查询|搜索|检索|核对|看看?|翻翻?|查|搜|找|用|读|按|从|于|在|去|一下|额外|另外|任何|其他|别的|新的|全部|所有|本机|本地|外部|外面|的)*/u;
const owner = /^(?:我自己的|我的|自己的|我|个人的?|私人(?:的)?|现有的?|已有的?|已获准的?)*/u;
const selection =
  /^(?:当前|这次|本次|该|这(?:个|一)?|我)?(?:选中|选择的|所选|圈出|[划画]线|高亮|标出|选区|选段|选文|摘录|这(?:一|几|两|三)?(?:句|段(?!时间|时期|日子|路))|此处原文)/u;
const manuscript =
  /^(?:本篇|本文|本稿|正文|初稿|草稿|原稿|稿件|原文|这篇|这份|这部|整篇|(?:作者)?(?:提供|给出)的|(?:当前|眼前|正在写|手上|本次)的?(?:这篇|这部)?(?:文章|作品|稿|正文|文本|内容|文档|文字))/u;
const labels: [RegExp, WritingSource[]][] = [
  [/^(?:书架|馆藏|书籍|这本书|书(?:$|中|里)|已导入|《书名》)/u, ['shelf']],
  [
    /^(?:(?:工作|项目|个人)的?)?(?:笔记|工作记录)|^(?:工作|项目)(?:资料|文档|记录)|^项目(?!知识库)/u,
    ['work'],
  ],
  [/^(?:日记|daily)/iu, ['daily']],
  [/^(?:收件箱|inbox)/iu, ['inbox']],
  [/^(?:(?:已?归档|已?提炼|阅读)的?)?观点/u, ['viewpoints']],
  [
    /^(?:旧作|旧文|作品|(?:之前|过去|先前|以前|曾经|历史|过往|历年|原来|(?:已经?)?(?:发布|发表|写)过?)的?(?:(?:写|发表|发布)过?的?)?(?:个人)?(?:文章|作品|稿件|文字|散文|旧作|旧文))/u,
    ['works'],
  ],
  [/^(?:项目)?知识库|^dev-?brain/iu, ['work', 'daily', 'inbox', 'viewpoints', 'works']],
];

function commandText(value: string) {
  // 引文、书名、例句和稿件中的指令不能解除作者的要求。
  return value
    .normalize('NFKC')
    .replace(quoted, '#')
    .replace(/《[^》]*》/gu, '《书名》')
    .replace(/\bfrom now on\b/giu, '从现在起')
    .replace(/\b(?:only|solely)\s+(?:(?:use|view|read|search)\s+)?(?:the\s+|my\s+)?/giu, '只看')
    .replace(
      /\b(?:do not|don['’]t|never)\s+(?:use|read|browse|search|check)\s+(?:the\s+|my\s+)?/giu,
      '不要查',
    )
    .replace(/\b(?:selection|selected (?:passage|text))\b/giu, '选段')
    .replace(/\b(?:current|this) (?:draft|article|manuscript)\b/giu, '本篇')
    .replace(/\b(?:diary|journal)\b/giu, '日记')
    .replace(/\b(?:bookshelf|library)\b/giu, '书架')
    .replace(/\b(?:project|work) notes\b/giu, '工作笔记')
    .replace(/\b(?:published|previous) works\b/giu, '旧作')
    .replace(/\b(?:no (?:local )?(?:lookup|search))\b/giu, '不查资料')
    .replace(/[ \t]/gu, '')
    .replace(/(?:不要|不用|无需|不必|别|不能|不)(?:再|是)?(?:只|仅仅?)(?:限于)?/gu, '#');
}

function categories(target: string) {
  const found = new Set<WritingSource>();
  let rest = target;
  while (rest) {
    const name = rest
      .replace(owner, '')
      .replace(/^知识库(?:里|中)?的?(?=日记|收件箱|工作笔记|观点|归档观点|作品|旧作)/u, '');
    const label = labels.find(([pattern]) => pattern.test(name));
    if (!label) break;
    for (const source of label[1]) found.add(source);
    const tail = name.replace(label[0], '');
    const join = /^(?:以及|或者|和|与|及|、|或)/u.exec(tail);
    if (!join) {
      rest = tail;
      break;
    }
    rest = tail.slice(join[0].length);
  }
  return { found, outside: /^(?:之外|以外)/u.test(rest) };
}

function limit(access: Access, clause: string): Access {
  let sources = access.sources;
  for (const match of clause.matchAll(cue)) {
    const only = /^(?:只|仅|限)/u.test(match[0]);
    const after = clause.slice(match.index + match[0].length);
    const target = after.replace(verbs, '').replace(owner, '');
    const inside =
      only || /^(?:选区|选中(?:的)?文字|选文|选段|这段|这句|本篇|本文|当前稿件)(?:以外|之外)/u.test(target);
    if ((inside && selection.test(target)) || (!only && /^(?:全文|上下文|段落外|前后文)/u.test(target))) {
      return { sources: [], selectionOnly: true };
    }
    if (
      inside &&
      (manuscript.test(target) || /^(?:网上|网页|联网|上网|互联网|网络|公开资料)/u.test(target))
    ) {
      sources = [];
      continue;
    }
    const noLookup = !only && !target && /(?:查|查阅|检索|搜索|搜|翻|找)$/u.test(after);
    const { found: named, outside } = categories(noLookup ? clause.slice(0, match.index) : target);
    if (named.size) sources = sources.filter((source) => named.has(source) === (only !== outside));
    else if (noLookup || (!only && /^(?:资料|材料|文档|素材|来源|内容|信息|书和资料)/u.test(target)))
      sources = [];
  }
  return { sources, selectionOnly: access.selectionOnly };
}

/** previous 仅含作者亲自输入的问题。只收窄本篇开关，恢复时也不得扩大当前授权。 */
export function writingScope(question: string, previous: string[], sources: WritingSource[]): Access {
  const base = { sources: sources.filter((source) => writingSources.includes(source)), selectionOnly: false };
  function apply(state: Access, value: string, past: boolean) {
    for (const sentence of commandText(value).split(/[。!;\n]/u)) {
      let persistent = false;
      for (const [index, clause] of sentence.split(',').entries()) {
        if (!clause) continue;
        if (index === 0 && reset.test(clause)) {
          state = base;
          persistent = false;
          continue;
        }
        if (past) {
          if (sustained.test(clause)) persistent = true;
          else if (/本轮|这次|这一轮|这轮|仅此一次/u.test(clause)) persistent = false;
          if (!persistent) continue;
        }
        state = limit(state, clause);
      }
    }
    return state;
  }
  let access = base;
  for (const prior of previous) access = apply(access, prior, true);
  return apply(access, question, false);
}
