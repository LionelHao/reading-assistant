import { answerSentences, type AnswerUnit } from './answer-units.ts';
import { matchesBookTitle } from './books.ts';
import type { Evidence } from './reading.ts';

// A topical lookup needs a subject, even when the search corpus excludes
// the document containing it. These keywords never become source cards.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const genericWords =
  /(?:类似|相似|相同|相近|相关|接近|其他|其它|别的|另一本|书架|书籍|图书|书中|书里|观点|看法|说法|主张|论点|思想|论述|表述|讨论|这种|这个|这类|当前|文献|资料|原文|选段|划线|选区|话题|主题|内容|有没有|是否有|查找|检索|搜索|[的和与中有无书])/gu;
export function genericShelfQuery(query: string) {
  return !/[\p{L}\p{N}]/u.test(query.normalize('NFKC').replace(genericWords, ''));
}

export function shelfTopicWords(selection: string) {
  const words = new Set<string>();
  for (const { segment, isWordLike } of segmenter.segment(selection.slice(0, 1600))) {
    if (
      !isWordLike ||
      segment.length < 2 ||
      segment.length > 32 ||
      !/\p{L}/u.test(segment) ||
      /^(?:一个|一些|就是|这个|一种|这样|自己|很好|已经|他们|我们|可以|如果|没有|什么|怎么|如何|以及|但是|因为|所以|对于|那么|不是|还是|需要|the|and|this|that|is|are|of|to|in)$/iu.test(
        segment,
      )
    )
      continue;
    words.add(segment);
    if (words.size === 12) break;
  }
  return [...words];
}

export const shelfGap = '本轮其他书籍的证据不足以确认有相似观点。';

// A final citation on an explanation must not bind the preceding standalone
// gap to that source. Keep references attached to the gap itself intact.
export function shelfStatements(unit: AnswerUnit) {
  if (unit.kind !== '事实' && unit.kind !== 'unmarked') return [unit];
  const text = unit.raw.replace(/^【事实】\s*/u, '');
  if (!text.startsWith(shelfGap) || text === shelfGap || answerSentences(text)[0] !== shelfGap) return [unit];
  return [
    { ...unit, raw: shelfGap },
    { ...unit, raw: text.slice(shelfGap.length).trim() },
  ];
}

// Only a self-contained book description with its own marker can precede
// an interpretation. Do not split quotations, conditions or qualifications.
export function shelfDescription(unit: AnswerUnit) {
  if (unit.kind !== '事实' && unit.kind !== 'unmarked') return;
  const split =
    /^((?:【事实】\s*)?《[^《》\n]+》[^。！？；“”「」『』"《》()（）\n\[［【〔]{4,400}\[本轮[1-9]\d*\])\s*[，,]\s*((?:能看出|可以看出|可见|这说明|由此可见).+)$/u.exec(
      unit.raw,
    );
  if (!split || /如果|假设|倘若|除非|并非|可能|未必|不一定/u.test(split[1])) return;
  return { ...unit, raw: split[1] + '。', recovered: true };
}

export function shelfAttributionFailure(text: string, cited: Evidence[]) {
  const titles = /《([^《》]+)》/gu;
  for (const [, title] of text.matchAll(titles)) {
    if (!cited.some((s) => s.kind === 'library' && matchesBookTitle(s.title, title)))
      return 'source_mismatch';
  }
  const claim = text
    .normalize('NFKC')
    .replace(titles, '')
    .replace(/\[\d+\]|【\d+】/gu, '');
  if (!/\p{L}/u.test(claim)) return 'not_verification';
}
