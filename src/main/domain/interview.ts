import { citationNumbers } from '../../shared/citations.js';
import type { Evidence } from './reading.ts';

const counts = new Map([
  ['一', 1],
  ['二', 2],
  ['两', 2],
  ['三', 3],
  ['四', 4],
]);
const quoted = /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|`[^`]*(?:`|$)/gu;
const interview = /面试(?:原?题|问题)|面经.{0,8}(?:题目|原题)|interview questions?/iu;
const lookup = /找|查|搜|检索|收录|有没有|有无|是否有|列出|给出原题|\b(?:find|search|look up)\b/iu;
const negative =
  /(?:不想|不希望|不需要|不是|不要|不用|无需|禁止|不必|不许|别|请勿|不)(?:再|你|让你|帮我|给我|去|在|从|到|向|任何|我的|个人|资料库?|书架|知识库|里|中|上|\s)*$|\b(?:do not|don't|never)\s*$/iu;

// Only a request to retrieve existing questions may imply access to the collection.
export function isInterviewLookup(question: string): boolean {
  const text = question.normalize('NFKC').replace(quoted, ' ');
  return text.split(/[,。;!?\n]/u).some((clause) => {
    const action = lookup.exec(clause);
    const target = interview.exec(clause);
    if (!action || !target || negative.test(clause.slice(0, action.index))) return false;
    if (
      /(?:假设|假如|如果|要是|假若|比如|例如|有人说|写着|原话|提到|\bif\b)/iu.test(
        clause.slice(0, action.index),
      )
    )
      return false;
    if (target.index < action.index && !/有没有|有无|是否有/u.test(action[0])) return false;
    return !/(?:生成|编写|拟定|出几道|模拟面试|改写成|(?:如何|怎么)(?:去|能)?(?:找|查|搜)|找不到|没找到|没有找到|(?:没|未|不曾)(?:搜|查)到)/u.test(
      clause,
    );
  });
}

// Source cards own destinations and citation numbers. Treat note Markdown as text,
// even when a question contains a reference definition or a second fake heading.
function plainText(value: string) {
  return (
    value
      .replace(/!?\[([^\]\n]*)\]\([^\n)]*\)/gu, (_, label: string) => (label === '原题' ? '' : label))
      .replace(/(?:\b[a-z][a-z\d+.-]*:\/\/|www\.)[^\s，。；！？]+/giu, '')
      .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
      // Escape array subscripts below instead of deleting parts of code examples.
      .replace(/(?<![a-zA-Z0-9_$\]])\[\d+\]|[［【][\d０-９\s,，、]+[］】]/gu, '')
      .replace(/[\\*`_~<>#&\[\]|]/gu, '\\$&')
      .replace(/^\s*([-+]|\d+[.)])(?=\s)/gmu, (marker) => marker.replace(/.$/u, '\\$&'))
      .trim()
  );
}

function original(source: Evidence, omitAnswer: boolean) {
  if (
    source.kind !== 'project' ||
    !source.interviewQuestion ||
    !source.path ||
    !/^L\d+(?:-L?\d+)?$/u.test(source.locator ?? '') ||
    !Number.isSafeInteger(source.number) ||
    source.number < 1
  )
    return;
  const [heading, ...body] = source.text.trim().split(/\r?\n/u);
  if (!/^(?:#{1,6}\s+|(?:Q\s*\d*|问(?:题\s*\d*)?)\s*[:：.])/iu.test(heading)) return;
  const title = plainText(heading.replace(/^#{1,6}\s+/u, ''));
  const path = plainText(source.path);
  if (!title || !path || /[\r\n]/u.test(path)) return;
  const cite = '[' + source.number + ']';
  const answer = plainText(body.join('\n').replace(/^\s*(?:(?:参考)?答案|A|答)\s*[:：]\s*/iu, ''));
  // Compatibility forms such as superscript digits must never link to a different card.
  if (citationNumbers([title, answer, path].join(' ')).size) return;
  const lines = answer
    ? answer.split(/\n\s*\n/u).map((p) => p.trim() + ' ' + cite)
    : ['本段未附答案。' + cite];
  // Preserve the retriever's truncation marker rather than claiming a complete answer.
  return [
    '**原题** ' + title + ' ' + cite,
    ...(omitAnswer ? [] : ['**资料所载答案** ' + lines.join('\n\n')]),
    '**出处** ' + path + ' ' + source.locator + ' ' + cite,
  ].join('\n\n');
}

/** Only for a single local lookup. Analysis, comparisons and custom formats still use synthesis. */
export function interviewAnswer(question: string, evidence: readonly Evidence[]): string | undefined {
  const omitAnswer =
    /(?:只|仅)(?:给|列|要|看|返回|显示|提供)(?:出|我)?(?:原题|题目|题干|问题)|(?:别|勿|不要|不想|不需要|不用|无需|不必).{0,8}(?:答案|解答|原答)|(?:答案|解答).{0,4}(?:不要|别给|不用|先不)/u.test(
      question,
    );
  if (
    !isInterviewLookup(question) ||
    (!omitAnswer && /(?:只|仅)(?:给|列|要|看|返回)/u.test(question)) ||
    /分析|解释|讲解|对比|比较|评价|改写|总结|归纳|翻译|出题|表格|分别|JSON/iu.test(question)
  )
    return;
  const count = /(?<![0-9])([一二两三四1-4])\s*道/u.exec(question)?.[1];
  const limit = count ? (counts.get(count) ?? Number(count)) : 4;
  const entries = evidence
    .map((source) => original(source, omitAnswer))
    .filter((entry) => entry !== undefined);
  return entries.slice(0, limit).join('\n\n') || undefined;
}
