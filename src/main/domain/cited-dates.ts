import { normalized } from './evidence.ts';
import type { Evidence } from './reading.ts';

// Calendar variants are only interchangeable within the same cited excerpt.
// Bare four-digit strings (identifiers, counts, prices) are not dates.
const calendarContext =
  /(?:\b(?:period|years?|born in|published in)|公元|年代|出生(?:于|年份)?|出版(?:于|年份)?|年份|时期|时间跨度)\s*[:：]?\s*$/iu;
const range = /(?<![\d.+−-])([12]\d{3})年?(?:至|到|[-~–—])([12]\d{3})年/gu;
const fullDate = /(?<![\d.+−-])([12]\d{3})年(\d{1,2})月(\d{1,2})[日号]/gu;

function exactRange(source: string, start: string, end: string) {
  const value = source.normalize('NFKC');
  for (const match of value.matchAll(
    /(?<![\d.+−-])([12]\d{3})\s*年?\s*(?:至|到|[-~–—])\s*([12]\d{3})(年)?(?![\d%人万亿倍元页册件]|\.\d|\s+(?:people|pages|items|units)\b)/gu,
  )) {
    if (match[1] !== start || match[2] !== end) continue;
    if (match[3] || calendarContext.test(value.slice(0, match.index))) return true;
  }
  return false;
}

function exactDate(source: string, year: string, month: string, day: string) {
  const value = normalized(source);
  return Array.from(
    value.matchAll(/(?<![\d.+−-])([12]\d{3})(?:年(\d{1,2})月(\d{1,2})[日号]|-(\d{2})-(\d{2})(?!\d))/gu),
  ).some(
    (m) => m[1] === year && Number(m[2] ?? m[4]) === Number(month) && Number(m[3] ?? m[5]) === Number(day),
  );
}

export function supportedCalendarYear(token: string, source: string, prefix: string) {
  if (/(?:历时|持续|长达|耗时|经过|用了|间隔|距今|过去|已有|约|近|每)$/u.test(prefix)) return false;
  if (!/^[12]\d{3}年$/u.test(token)) return false;
  const value = source.normalize('NFKC');
  for (const match of value.matchAll(
    /(?<![\da-zA-Z.+−-])([12]\d{3})(?=$|[，,。);；]|\.(?!\d)|-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\d))/gu,
  )) {
    if (match[1] !== token.slice(0, 4)) continue;
    const after = value.slice(match.index + 4);
    if (
      /^-\d\d-\d\d/u.test(after) ||
      (calendarContext.test(value.slice(0, match.index)) && !/^,\d/u.test(after))
    )
      return true;
  }
  return false;
}

// Preserve offsets used by percentage checks. A full date or interval must
// match as a whole, never by finding its individual numbers on unrelated cards.
export function checkCalendar(claim: string, cited: Evidence[]) {
  let checked = claim;
  for (const pattern of [range, fullDate]) {
    for (const match of claim.matchAll(pattern)) {
      const ok = cited.some(({ text }) =>
        pattern === range
          ? exactRange(text, match[1], match[2])
          : exactDate(text, match[1], match[2], match[3]),
      );
      if (!ok) return;
      checked =
        checked.slice(0, match.index) +
        ' '.repeat(match[0].length) +
        checked.slice(match.index + match[0].length);
    }
  }
  return checked;
}
