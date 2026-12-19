import type { PdfRange, PdfRanges } from './reading.ts';

function part(value: unknown): PdfRange {
  if (
    !value ||
    typeof value !== 'object' ||
    !('page' in value && 'start' in value && 'end' in value) ||
    typeof value.page !== 'number' ||
    typeof value.start !== 'number' ||
    typeof value.end !== 'number' ||
    ![value.page, value.start, value.end].every(Number.isSafeInteger) ||
    value.page < 1 ||
    value.start < 0 ||
    value.end <= value.start
  )
    throw new Error('跨页选区位置无效，请重新选择。');
  return { page: value.page, start: value.start, end: value.end };
}

/** PDF.js 原生字层用 br 换行，不计入文字偏移。OCR 的换行是实际文字节点。 */
export function pdfSelection(
  value: unknown,
  page: unknown,
  text: unknown,
  body: { pages: string[]; ocrPages?: Record<number, unknown> },
): PdfRanges {
  if (!Array.isArray(value) || value.length !== 2 || typeof text !== 'string' || !text.trim())
    throw new Error('跨页划线需要相邻两页的文字。');
  if (text.length > 4000) throw new Error('跨页选文过长，请缩短后再试。');
  const left = part(value[0]);
  const right = part(value[1]);
  if (left.page !== page || right.page !== left.page + 1 || right.page > body.pages.length)
    throw new Error('跨页选区必须位于相邻两页。');
  const ranges: PdfRanges = [left, right];
  const parts = ranges.map(({ page, start, end }, i) => {
    const original = body.pages[page - 1];
    const indexed = body.ocrPages?.[page] ? original : original.replace(/\n/gu, '');
    const slice = indexed.slice(start, end);
    const outside = (i === 0 ? indexed.slice(end) : indexed.slice(0, start)).trim();
    // 页尾只允许略过原文中完整、独占一行的数字，不能跳过正文或截掉行内数字。
    const footer = i === 0 && outside && original.trimEnd().match(/\n[^\S\n]*(\d{1,5})$/u)?.[1];
    if (
      end > indexed.length ||
      !slice ||
      slice.trim() !== slice ||
      /\p{Surrogate}/u.test(slice) ||
      (outside && outside !== footer)
    )
      throw new Error('跨页选区与原页位置不符，请重新选择。');
    return slice;
  });
  if (text !== parts.join('\n')) throw new Error('跨页选文与原文不符，请重新选择。');
  return ranges;
}

export function samePdfRanges(a?: PdfRanges, b?: PdfRanges): boolean {
  if (!a || !b) return a === b;
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === 2 &&
    b.length === 2 &&
    a.every((r, i) => r?.page === b[i]?.page && r?.start === b[i]?.start && r?.end === b[i]?.end)
  );
}
