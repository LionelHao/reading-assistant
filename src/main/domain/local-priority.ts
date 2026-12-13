import { webSearchPermission } from './web-intent.ts';

// Preserve offsets and original wording. Commas or commands inside citations
// and titles are part of the topic, never independent requests.
const quoted =
  /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|\x60[^\x60]*(?:\x60|$)|《[^》]*(?:》|$)|'[^'\n]*'/gu;
const boundary =
  /[,，。;；!！?？\n]+|(?=(?:然后|同时|另外|顺便|再|并且|也|并)\s*(?:去|到|在)?\s*(?:上网|联网|网上|互联网上|网络上))/gu;

// Called after an exclusive local scope has been established. A web request
// explicitly attached to another clause must not supply book names or note types.
export function withoutWebRequest(question: string): string | undefined {
  const masked = question.replace(quoted, (part) => '字'.repeat(part.length));
  const parts: string[] = [];
  let start = 0;
  let removed = false;
  function take(end: number) {
    const part = masked.slice(start, end).trim();
    if (!part) return;
    const command = part.replace(/^(?:然后|最后|接着|顺便|并且|并|之后|接下来)\s*/u, '');
    if (
      webSearchPermission(command).requested ||
      /^(?:请|再|也|去|同时|\s)*(?:上网|联网)补充/u.test(command)
    ) {
      removed = true;
    } else {
      parts.push(question.slice(start, end).trim());
    }
  }
  for (const match of masked.matchAll(boundary)) {
    if (
      !match[0] &&
      /(?:不|不要|不可|不许|不能|禁止|不用|请勿|别|无需|不必|避免|不需要|不得)\s*$/u.test(
        masked.slice(start, match.index),
      )
    )
      continue;
    take(match.index);
    start = match.index + match[0].length;
  }
  take(question.length);
  return removed && parts.length ? parts.join('，') : undefined;
}

// Only use a short, reader-supplied subject from a simple affirmative local
// lookup. Pronouns, multiple subjects and conditional requests still need a plan.
const namedLookup =
  /^(?:请|帮我|麻烦|最后|再|\s)*(?:只|仅|仅限|限于)(?:能|允许)?(?:查找|搜索|查询|检索|查阅|查|搜|看|在|从|去|到)\s*(?:我的|个人)?(?:知识库|项目笔记|dev[- ]?brain|书架|资料库)\s*(?:里(?:面)?|中|内|上)?(?:的)?(?:帮我)?(?:查找|搜寻|搜索|查询|检索|查|搜|找)?(?:一下)?(?:关于)?\s*([\p{L}\p{N}.+# -]{2,60}?)\s*(?:相关的?|的)?(?:资料|笔记|内容|记录|文档|文章|材料)?$/iu;
const unresolved =
  /它|他们|他的|她的|那|这|前者|后者|两者|上述|之前|上次|刚才|上面|上[一个篇条]|前文|前面|前述|该(?:方案|文|内容|项目|条|篇|问题|例|资料)|所说|所述|选段|选区|划线|原文|相关|有关|什么|怎么|如何|哪些|能否|如果|只查|上网|联网|不要|别查|禁止|以及|或者|和|与|(?:^|\s)(?:this|that|these|it|they|those)(?:\s|$)/iu;
const generic =
  /^(?:资料|内容|项目|相关|更多|信息|细节|详情|例子|一些|面试题|原题|问题|答案|方案|主题|定义|笔记|文档|记录|材料|文章|一下|补充|知识库|书架)+$/u;
export function localSubject(question: string): string | undefined {
  const subject = namedLookup.exec(question.normalize('NFKC'))?.[1].trim();
  if (!subject || subject.length < 2 || unresolved.test(subject) || generic.test(subject)) return;
  return subject;
}
