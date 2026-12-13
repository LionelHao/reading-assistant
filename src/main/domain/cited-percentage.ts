import { normalized } from './evidence.ts';
import type { Evidence } from './reading.ts';

const count = /(?<![\w.+−第-])(\d{1,12})(人|位|名|粒|株|个|份|项|册|本|户|张|件|篇|次|条|组|台|只|例)/gu;
const sentenceBreak = /[。！？!?;；\r\n]|\.\s/u;

// Limit inference to an unambiguous pair of counts. Page numbers, dates and
// ordinals cannot supply an operand. Never pool counts across sentences/cards.
function hasCounts(text: string, part: string, total: string) {
  return text.split(sentenceBreak).some((sentence) => {
    const counts = Array.from(normalized(sentence).matchAll(count));
    if (counts.length !== 2) return false;
    const [a, b] = counts;
    return a[2] === b[2] && ((a[1] === part && b[1] === total) || (b[1] === part && a[1] === total));
  });
}

function exactPercentage(part: string, total: string, value: string) {
  if (!/^\d{1,3}(?:\.\d{1,6})?%$/u.test(value)) return false;
  const numerator = BigInt(part);
  const denominator = BigInt(total);
  if (denominator === 0n || numerator > denominator) return false;
  // Cross-multiply with the displayed precision. No float tolerance or eval.
  const [whole, fraction = ''] = value.slice(0, -1).split('.');
  return numerator * 100n * 10n ** BigInt(fraction.length) === denominator * BigInt(whole + fraction);
}

// In “共申报8项、通过3项，即37.5%” the verbs bind the two counts to
// different roles. Neither an unordered pair nor an unrelated literal will do.
function statedCounts(claim: string, offset: number, value: string, cited: readonly Evidence[]) {
  const prefix = claim.slice(0, offset);
  if (!/,(?:即|\p{Script=Han}{1,8}率为)$/u.test(prefix)) return;
  const amounts = Array.from(claim.matchAll(count));
  if (amounts.length < 2) return;
  const [total, part] = amounts;
  const heading = /^(?:(第\d{1,6}天)?(\p{Script=Han}{1,8})率:)?共(\p{Script=Han}{1,8})$/u.exec(
    prefix.slice(0, total.index),
  );
  // Once the text makes a calculation, never fall back to a percentage
  // found elsewhere. Plain quotations keep the literal check below.
  if (!heading) return;
  if (amounts.length !== 2 || total[2] !== part[2]) return false;
  if (!/^(?:$|\[\d+\]|[。！？!?;；])/u.test(claim.slice(offset + value.length))) return false;
  if (!exactPercentage(part[1], total[1], value)) return false;
  const action = /^[,、](?:其中)?(\p{Script=Han}{1,8})$/u.exec(
    prefix.slice(total.index + total[0].length, part.index),
  );
  if (!action) return false;
  const [, day, rate, base] = heading;
  const verb = action[1];
  const link = prefix.slice(part.index + part[0].length);
  if ((rate && rate !== verb) || base === verb || ![',即', ',' + verb + '率为'].includes(link)) return false;

  if (cited.some(({ text }) => text.split(sentenceBreak).some((s) => normalized(s) === prefix + value)))
    return true;
  if (cited.length !== 1) return false;
  return cited[0].text.split(sentenceBreak).some((sentence) => {
    const text = normalized(sentence);
    const pair = Array.from(text.matchAll(count));
    if (pair.length !== 2 || pair[0][0] !== total[0] || pair[1][0] !== part[0]) return false;
    const before = text.slice(0, pair[0].index);
    if (!before.endsWith(base) || /未|没|非|不|无|约|预计|计划|漏|少|拟/u.test(before)) return false;
    if (pair[1].index + part[0].length !== text.length) return false;
    const between = text.slice(pair[0].index + total[0].length, pair[1].index);
    if (/左右|上下|至多|至少|以内|以下|以上|不足|不到|多|余|约/u.test(between)) return false;
    const detail = /^\p{Script=Han}{0,8}[,、](第\d{1,6}天)?(?:其中)?(?:共)?(\p{Script=Han}{1,8})$/u.exec(
      between,
    );
    return Boolean(detail && (!day || day === detail[1]) && detail[2] === verb);
  });
}

// The offset refers to normalized text. Keep the original line breaks for
// prose so two separate statements cannot become a single calculation.
export function supportsPercentage(text: string, offset: number, value: string, cited: readonly Evidence[]) {
  const claim = normalized(text);
  const prefix = claim.slice(0, offset);
  const ratio = /(?<![\w.+−*/÷×%^-])(\d{1,12})[÷/](\d{1,12})=$/u.exec(prefix);
  if (!ratio) {
    if (/[\d)]=$/u.test(prefix)) return false;
    const derived = statedCounts(claim, offset, value, cited);
    if (derived !== undefined) return derived && !/[\r\n]/u.test(text);
    return cited.some(({ text }) =>
      normalized(text)
        .match(/[+−-]?\d+(?:\.\d+)?%/gu)
        ?.includes(value),
    );
  }
  const [, part, total] = ratio;
  if (!exactPercentage(part, total, value)) return false;
  // Check any counts repeated in prose as well as the operands in the equation.
  for (const [quantity] of claim.matchAll(count)) {
    if (!cited.some(({ text }) => normalized(text).match(count)?.includes(quantity))) return false;
  }
  return cited.some(
    ({ text }) =>
      hasCounts(text, part, total) ||
      normalized(text)
        .match(/(?<![\w.+−*/÷×%^-])\d+[÷/]\d+=\d+(?:\.\d+)?%/gu)
        ?.includes(ratio[0] + value),
  );
}
