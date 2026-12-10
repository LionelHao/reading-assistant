import type { prepareEvidence } from './answer.ts';
import { contentTerms } from './evidence-grade.ts';

type Evidence = ReturnType<typeof prepareEvidence>;

function overlap(terms: string[], excerpt: string) {
  const words = new Set(contentTerms(excerpt));
  const matches = terms.filter((term) => words.has(term));
  const exact = terms.every((term) => !term.includes('_') || words.has(term));
  return {
    count: matches.length,
    relevant: exact && matches.length >= Math.min(2, terms.length) && terms.length > 0,
  };
}

// 仅模拟摘录。以码点切分重叠窗口，避免截断代理对或把资料中的引用编号带入草稿。
function* excerpts(text: string) {
  for (const sentence of text.split(/[\r\n\[\]［］【】]|(?<=[。！？])/u)) {
    const chars = Array.from(sentence.trim());
    for (let start = 0; start < chars.length; start += 50) {
      yield chars
        .slice(start, start + 100)
        .join('')
        .trim();
      if (start + 100 >= chars.length) break;
    }
  }
}

export function mockDraft({ question, sources }: Evidence, revising = false): string {
  const terms = contentTerms(question);
  let best = '';
  let score = 0;
  // 修订时重新核对编号，并在本轮全部证据中挑选更切题的摘录。
  for (const source of revising ? sources : sources.slice(0, 1)) {
    for (const excerpt of excerpts(source.text)) {
      const { count, relevant } = overlap(terms, excerpt);
      // 优先保留精确标识符，同分时沿用原文顺序。
      const value = count + (relevant ? terms.length : 0);
      if (value > score && (!revising || relevant)) {
        score = value;
        best = excerpt + ' [' + source.number + ']';
      }
    }
  }
  return best;
}

// 这是针对单段逐字摘录的窄契约。整组有依据、实际引对、切题分别判断。
export function mockReflection({ question, sources }: Evidence, draft: string) {
  const match = /^([^\r\n\[\]［］【】]+?)(\[[1-9]\d*\]|［[１-９][０-９]*］|【[1-9１-９][0-9０-９]*】)$/u.exec(
    draft.trim(),
  );
  const excerpt = match?.[1].trim() ?? '';
  if (!match || !/[\p{L}\p{N}]/u.test(excerpt))
    return { relevant: false, grounded: false, citationSupport: false };
  const number = Number(match[2].normalize('NFKC').slice(1, -1));
  return {
    relevant: overlap(contentTerms(question), excerpt).relevant,
    grounded: sources.some((source) => source.text.includes(excerpt)),
    citationSupport: sources.some((source) => source.number === number && source.text.includes(excerpt)),
  };
}
