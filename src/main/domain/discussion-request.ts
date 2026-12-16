// A direct request for a position must survive a legacy plan. Quoted text,
// asking for the author's view, and a question about a page number do not count.
const position =
  /(?:你|您)们?(?:自己)?对(?:于)?[^?。!\n]{1,48}(?:的(?:看法|想法|观点|判断|评价|意见)|有什么(?:看法|想法|意见)|怎么看|如何评价)|(?:你|您)们?(?:自己)?(?:怎么(?:看|想|评价)|如何(?:看|评价)|(?:觉得|认为)(?:呢|怎么样|如何|[?。!]|$)|(?:觉得|认为)[^?。!\n]{0,18}(?:值得|可行|合理|公平|靠谱吗|好不好)|(?:有?什么|有何)(?:看法|意见|想法|观点|见解)|(?:同意|赞成|认同)吗)|(?:说说|说一说|谈谈|谈一谈|聊聊|讲讲|给出|分享|表达|听听|谈|说)(?:一下)?(?:(?:你们?|您|自己)(?:自己)?的?)?(?:想法|看法|意见|判断|观点|立场|见解)|(?:再|然后|并|请|你来|之后|后)评价|(?:你的|您的)(?:看法|意见|观点|判断|想法)(?:呢|是什么|如何)|\b(?:what do you think|what(?:'s| is) your (?:take|opinion|view)|do you agree)\b/giu;
const decline =
  /(?:无需|不用|不要|不必|不想|不需要|别|勿|不是|不问|不谈|不)(?:再|先|让|听|问|你|您|我|来|去|\s)*$/u;
const verify =
  /核对|查证|核实|核查|验证|求证|证实|考证|查阅|查一下|查询|检索|搜索|查找|逐字|原题|出处|页码|哪一?页|哪一?章|引文|引用|(?:原文|书里|作者).{0,10}(?:提过|提到|写道|说|认为|指出)|是否属实|真的假的|是真的吗|有这个事实吗|(?:给出|提供).{0,8}(?:证据|依据)|\b(?:verify|fact[- ]?check|cite|citation|quote|search|which page)\b/iu;

// “我查过资料，现在你怎么看” mentions prior work, not a new lookup.
const lookup =
  /(?:^|[,。!?\s]|请|请你|你|帮我|麻烦|再|也|去|先)(?:先查|查完|查过|查资料|查后|查清|查实|查一查|先搜|搜完)/u;
const indirect =
  /推[断论]|假设|假如|反例|反问|追问|提问|问我|想象|讨论|(?:能否|能不能|可以|能)(?:推[出断]|说明|看出|确定|断定|判断|认定)|你(?:会|认为|觉得|有何感受|如何理解)|(?:可行|合理|公平)吗/gu;
const extraction =
  /解释|释义|原意|逐句|列出|抄出|提取|复述|照抄|找出|找一下|概括|总结|原句|原话|摘[录抄]|朗读|改写|有没有提到|是否提到|上网|联网|谁|几[个名位时天次年]|周几|多少|何时|什么时候|在哪|哪里|哪[年天位个]|写了什么|提[到及]了什么|是什么|有没有写|作者.{0,8}(?:想法|看法|意见|观点|立场)/u;

// Callers pass the same normalized, unquoted reader commands. A punctuation
// mark cannot authorize a direct answer, and a named source is not a goal.
export function discussionRequest(text: string) {
  let judgment = false;
  let declined = false;
  for (const match of text.matchAll(position)) {
    if (decline.test(text.slice(0, match.index))) {
      declined = true;
      continue;
    }
    if (/^(?:出|到|得出)/u.test(text.slice(match.index + match[0].length))) continue;
    judgment = true;
  }
  const check = verify.test(text) || lookup.test(text);
  const selectionQuestion = text.replace(/(?:你的|您的)(?:看法|意见|观点|判断|想法)是什么/gu, '');
  const selectionDiscussion =
    !check &&
    !extraction.test(selectionQuestion) &&
    (judgment ||
      (!declined && [...text.matchAll(indirect)].some((match) => !decline.test(text.slice(0, match.index)))));
  return { judgment, declined: declined && !judgment, check, selectionDiscussion };
}
