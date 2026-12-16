import type { Evidence } from './reading.ts';
import { citationNumbers } from '../../shared/citations.js';

const numericMarker = /[［【〔\[]\s*([0-9０-９]+(?:\s*[,，、]\s*[0-9０-９]+)*)\s*[］】〕\]]/gu;
const issuedMarker = /\[本轮[0-9０-９]+\]|［本轮[0-9０-９]+］|【本轮[0-9０-９]+】/gu;

// Use the same notation for every group and source regardless of history.
// The UI and source bindings still use the original numeric identifiers.
export function citationMarker(number: number) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('本轮证据编号无效。');
  return '[本轮' + number + ']';
}

// Project only an authorized, already bounded model copy. The stored transcript
// and checks against the original text (including web leak detection) stay intact.
export function historicalText(text: string) {
  return text
    .replace(issuedMarker, (token) => '〔旧引' + token.slice(3, -1).normalize('NFKC') + '〕')
    .replace(numericMarker, (_, group: string) =>
      group
        .normalize('NFKC')
        .split(/\s*[,、]\s*/u)
        .map((n) => '〔旧引' + n + '〕')
        .join(''),
    );
}

export function requestCitations(history: readonly string[], numbers: readonly number[]) {
  const old = new Set<number>();
  for (const passage of history) {
    for (const match of passage.normalize('NFKC').matchAll(/〔旧引(\d+)〕/gu)) old.add(Number(match[1]));
  }
  const current = new Set(numbers);
  return {
    old: [...old],
    resolve(raw: string) {
      // Never accept a bare reused number, even when the current card exists.
      // Nonstandard markers would be invisible to the card renderer. Reject the
      // unit even if it also contains a separate valid marker.
      // Use the renderer's normalization even for an isolated bare marker.
      // Superscript digits must not evade the historical-number check.
      const bare = citationNumbers(raw);
      let invalid =
        [...bare].some((n) => old.has(n)) ||
        [...raw.matchAll(numericMarker)].some(([marker]) => citationNumbers(marker).size !== 1);
      const text = raw.replace(issuedMarker, (token) => {
        const digits = token.slice(3, -1).normalize('NFKC');
        const n = Number(digits);
        if (String(n) !== digits || !current.has(n) || bare.has(n)) invalid = true;
        return '[' + n + ']';
      });
      const malformed =
        /[【〔\[]\s*\d+\s*(?=$|[【〔\[。！？])|[【〔\[]\s*(?:本轮|旧引)|[【〔\[]\s*[【\[]\d+[】\]]|[【\[]\d+[】\]]\s*[】〕\]]/u;
      return { text, invalid: invalid || malformed.test(text.normalize('NFKC')) };
    },
  };
}

// Snapshot the request and the UI cards separately. An approved recollection
// has a private model excerpt and a shorter persisted locator. A web source
// has no persisted card until the first accepted citation.
export function bindEvidence(evidence: readonly Evidence[], cards: readonly Evidence[]) {
  const snapshot = (rows: readonly Evidence[]) => {
    const map = new Map<number, Evidence>();
    for (const row of rows) {
      if (!Number.isSafeInteger(row.number) || row.number < 1 || map.has(row.number))
        throw new Error('本轮证据编号不唯一或无效。');
      map.set(row.number, { ...row });
    }
    return map;
  };
  const issued = snapshot(evidence);
  const saved = snapshot(cards);
  function matches(a: Evidence, b: Evidence | undefined) {
    return (
      b !== undefined &&
      a.kind === b.kind &&
      a.document === b.document &&
      a.title === b.title &&
      a.url === b.url &&
      a.path === b.path &&
      a.locator === b.locator &&
      a.contentHash === b.contentHash &&
      a.retrievedAt === b.retrievedAt &&
      a.publishedAt === b.publishedAt &&
      a.page === b.page &&
      a.start === b.start &&
      a.end === b.end &&
      a.sourceStart === b.sourceStart &&
      a.sourceEnd === b.sourceEnd &&
      a.text === b.text
    );
  }
  return (number: number, current: readonly Evidence[], visible: readonly Evidence[]) => {
    const source = issued.get(number);
    if (
      !source ||
      !matches(
        source,
        current.find((e) => e.number === number),
      )
    )
      return false;
    const card = visible.find((e) => e.number === number);
    const original = saved.get(number);
    return original ? matches(original, card) : !card || matches(source, card);
  };
}
