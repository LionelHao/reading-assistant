import { citationNumbers } from '../../shared/citations.js';
import type { RecalledRound } from './companions.ts';
import type { Scope, Source } from './reading.ts';

export type RecallMaterial = { record: Omit<RecalledRound, 'number'>; source: Source };

const blocked =
  /(?:别|不要|不必|不许|不想|不用|不得|不准|不需要|不能|不查|不提|不看|不翻|不参考|不读取|不希望|不查阅|不联系|忽略|禁止|无需|跳过|排除|勿).{0,10}(?:以前|以往|之前|过去|过往|曾经|当年|从前|历史|旧|回忆|回顾|回看|翻看|记忆|上次|那次|(?:其他|别的)(?:讨论|对话|聊天)|知识库|个人资料)|不(?:再|去)?(?:回看|回顾|翻看|回忆)|(?:仅|只).{0,4}(?:聊这次|聊现在|看眼前|谈当下|谈今天)|(?:do not|don't|never|skip).{0,16}(?:recall|memory|previous|past|history)/iu;
export function excludesPastDiscussions(command: string) {
  return (
    blocked.test(command) ||
    /(?:只|仅)(?:看|读|参考|聊|谈)(?:本场|这场|本次|当前)(?:的)?(?:讨论|对话|聊天)|(?:别|不要|不用|不|禁止|无需)(?:再|去|回|检索|查阅|搜索|查|参考|使用|翻|看|读|提|的|我|我们|任何|其他|之前|过去|以往|以前|过往|旧|历史|上次|\s)*(?:讨论|对话|聊天|旧话)/u.test(
      command,
    )
  );
}

const asksForPast =
  /(?:^|请|帮我|一起|能否|能不能|可以|麻烦你|给我)回忆(?:一下|下|我们|当年|以前|那次|上次|之前)|(?:查|找|回看|回顾|翻翻).{0,10}(?:以前|上次|曾经|之前|过去|过往|历史|原来的|当年|那次|我和).{0,16}(?:讨论|对话|聊天|谈话|聊过|原话|记录)|过往讨论|历史讨论|旧(?:的)?(?:对话|讨论|聊天)|(?:以前|之前|过去|曾经|当年|上次|那次|去年|前年|[两一二三四五六七八九十\d]+年前)[^。！？!?\n]{0,35}(?:讨论|聊|谈|交流|我[们]?.{0,6}(?:说|提|问|觉得|想|认为|记得|讲|怎么|发生)|你说|观点|看法|提过|还记得)|(?:我|我们|你).{0,4}(?:还记得|当年|以前|曾经|曾说|那次|去年|上次)[^。！？!?\n]{0,30}(?:说|聊|谈|讨论|想|认为|问|提|讲|觉得)|(?:previous|earlier|past|old) (?:discussion|conversation|chat)|remember when/iu;

const quotedText =
  /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|`[^`]*(?:`|$)|(?<!\w)'[^']*'(?!\w)/gu;
const numberedRound = /第.{1,8}轮/u;
const namedRoundRecall =
  /(?:回看|回顾|翻看|回忆)[^。！？!?，,;；\n]{0,24}《书名》(?:的|上次|以前|那次|讨论|对话|里|中|\s){0,10}第\s*[零〇一二三四五六七八九十百千两\d]{1,8}\s*轮/u;

/** Explicit reader constraints take priority over both a past-tense cue and a topic match. */
export function recallIntent(text: string, scope: Scope | null, reflection = false) {
  const normalized = text.normalize('NFKC');
  const marked = normalized.replace(quotedText, ' ').replace(/《[^》]+》/gu, '《书名》');
  const question = marked.replaceAll('《书名》', ' ');
  if (
    (scope && scope !== 'projects' && scope !== 'all') ||
    blocked.test(question) ||
    /本场|本轮|这轮|(?:本次|当前|这场|这次|刚才).{0,6}(?:讨论|对话|聊天)/u.test(question)
  )
    return;
  // A round normally belongs to the current conversation. Only an explicit
  // request for a numbered round in a named book can start the consent flow.
  const request = namedRoundRecall.exec(marked);
  if (request && !/(?:本次|当前|这场|这次|刚才)/u.test(request[0])) return 'explicit';
  if (reflection) return 'explicit';
  if (numberedRound.test(question)) return;
  // A past-tense cue must not absorb a new decision from the next sentence.
  if (asksForPast.test(question)) return 'explicit';
  if (
    scope ||
    // A quoted recall instruction must not trigger a topic-based lookup either.
    (normalized !== question && (numberedRound.test(normalized) || asksForPast.test(normalized))) ||
    /原文|查证|核实|核查|页码|第几页|哪一?页|哪一?章|怎么读|读音|拼音|释义|词义|翻译|出处|原题|面试题|定义|逐字|总结|概述|目录|这句话是什么意思|\b(?:define|translate|page|pronounce)\b/iu.test(
      question,
    )
  )
    return;
  if (question.trim().length >= 6) return 'related';
}

export function archivedRoundUrl(sha: string, path: string, locator: string) {
  const location = path.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/LionelHao/dev-brain/blob/${sha}/${location}#${locator}`;
}

export function recallSource(
  row: { path: string; sha: string; locator: string },
  record: RecallMaterial['record'],
): Source {
  const { title, date, round } = record;
  // Only the locator is persisted. The original words live in the vault and
  // the transient request, never in a second copy of the citation card.
  return {
    kind: 'project',
    title: `过往讨论 · 《${title}》 · ${date} · 第 ${round} 轮`,
    text: `查看 ${date} 第 ${round} 轮的提问和回复`,
    path: row.path,
    locator: row.locator,
    url: archivedRoundUrl(row.sha, row.path, row.locator),
  };
}

// Archive-only records lack trustworthy participant IDs. Never infer one from a
// name inside Markdown. Ambiguous headings and nested citations fail closed.
export function standaloneWords(original: string, round: number) {
  const marker = `\n## 第 ${round} 轮\n\n### 提问\n\n`;
  const parts = original.split(marker);
  if (parts.length !== 2 || /^#{2,3} /mu.test(parts[0])) return;
  const pair = parts[1].trim().split('\n\n### 回复（complete）\n\n');
  if (pair.length !== 2 || pair.some((text) => !text.trim() || /^#{2,3} /mu.test(text))) return;
  const [question, text] = pair;
  if (text === '（没有可见回复）' || citationNumbers(text).size) return;
  return { question, replies: [{ name: '当时的助理', text }] };
}
