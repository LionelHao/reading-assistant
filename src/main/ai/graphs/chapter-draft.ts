import { z } from 'zod';
import type { Source } from '../../domain/reading.ts';

const summaryEntry = z.object({
  text: z.string().max(240).trim().min(1),
  refs: z.array(z.int().positive()).min(1),
});
const pointEntry = summaryEntry.extend({
  title: z.string().trim().min(1),
  kind: z.enum(['概念', '方法', '公式', '示例', '适用条件']),
  aliases: z.array(z.unknown()).catch([]),
});

type Summary = z.output<typeof summaryEntry>;
export type Draft = {
  summary: Summary[];
  points: (Summary & { title: string; kind: string; aliases: string[] })[];
};

export interface Span {
  id: number;
  page?: number | null;
  section?: string;
  text: string;
}

export function splitSpans(spans: Source[]): Span[][] {
  const batches: Span[][] = [];
  let size = 0;
  for (const [index, span] of spans.entries()) {
    if (!batches.length || size + span.text.length > 12_000) {
      batches.push([]);
      size = 0;
    }
    batches[batches.length - 1].push({
      id: index + 1,
      page: span.page,
      section: span.sectionPath,
      text: span.text,
    });
    size += span.text.length;
  }
  return batches;
}

const draftShape = z.object({ summary: z.array(z.unknown()), points: z.array(z.unknown()) });
const unique = <T>(items: T[]) => [...new Set(items)].slice(0, 3);

/** 与现有章节缓存兼容。只保留有本次输入出处的条目，单条无效不丢掉整批。 */
export function parseDraft(text: string, allowed: Set<number>, final: boolean): Draft | null {
  const raw: unknown = JSON.parse(
    text
      .trim()
      .replace(/^\x60\x60\x60(?:json)?\s*/iu, '')
      .replace(/\s*\x60\x60\x60$/u, ''),
  );
  const parsed = draftShape.safeParse(raw);
  if (!parsed.success) return null;
  const seen = new Set<string>();
  function accept(kind: string, entry: Summary) {
    const key = kind + entry.text.normalize('NFKC').replace(/\s+/gu, '');
    if (seen.has(key) || entry.refs.some((ref) => !allowed.has(ref))) return false;
    seen.add(key);
    return true;
  }
  const summary = parsed.data.summary
    .flatMap((entry) => {
      const result = summaryEntry.safeParse(entry);
      if (!result.success || !accept('s', result.data)) return [];
      return [{ text: result.data.text, refs: unique(result.data.refs) }];
    })
    .slice(0, final ? 5 : 3);
  const points = parsed.data.points
    .flatMap((entry) => {
      const result = pointEntry.safeParse(entry);
      if (!result.success || !accept('p', result.data)) return [];
      const { text, title, kind, aliases, refs } = result.data;
      return [
        {
          text,
          refs: unique(refs),
          title: title.slice(0, 80),
          aliases: unique(
            aliases.flatMap((alias) =>
              typeof alias === 'string' && alias.trim() ? [alias.trim().slice(0, 70)] : [],
            ),
          ),
          kind,
        },
      ];
    })
    .slice(0, final ? 8 : 4);
  return summary.length && points.length ? { summary, points } : null;
}
