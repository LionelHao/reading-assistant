import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Source } from '../../domain/reading.ts';
import { parseDraft } from '../graphs/chapter-draft.ts';
import { chapterPromptRevision } from '../prompts/index.ts';

type Chapter = { id: number; path: string; spans: Source[] };
const cached = z.object({
  chapter: z.int().positive(),
  model: z.hash('sha256'),
  key: z.hash('sha256'),
  result: z.string().max(65536),
});

/** The desktop cache key binds the prompt revision, model identity, document,
 * chapter and all source spans. The model identity is already a digest.
 * Skip ambiguous chapters instead of reading the desktop's generation settings. */
function readChapterNotes(path: string, document: string, getChapters: () => Chapter[]) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT chapter,model,key,result FROM chapter_study
      WHERE document=? AND state='ready' GROUP BY chapter HAVING count(*)=1
      AND length(result)<=65536 ORDER BY chapter LIMIT 256`,
      )
      .all(document);
    if (!rows.length) return [];
    const chapters = new Map(getChapters().map((c) => [c.id, c]));
    return rows.flatMap((row) => {
      const parsed = cached.safeParse(row);
      if (!parsed.success) return [];
      const { chapter, model, key, result } = parsed.data;
      const current = chapters.get(chapter);
      if (!current) return [];
      const spans = current.spans.map((s) => [s.page, s.sourceStart, s.sourceEnd, s.text]);
      const signature = createHash('sha256')
        .update(JSON.stringify([chapterPromptRevision, model, document, current.path, spans]))
        .digest('hex');
      if (key !== signature) return [];
      const draft = parseDraft(result, new Set(spans.map((_, index) => index + 1)), true);
      if (!draft) return [];
      const resolve = <T extends { refs: number[] }>(entry: T) => ({
        ...entry,
        sources: entry.refs.map((n) => current.spans[n - 1]),
      });
      return [{ chapter, summary: draft.summary.map(resolve), points: draft.points.map(resolve) }];
    });
  } finally {
    db.close();
  }
}

export function cachedHints(path: string | undefined, document: string, getChapters: () => Chapter[]) {
  try {
    if (!path || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return [];
    return readChapterNotes(path, document, getChapters);
  } catch {
    console.warn('章节缓存暂不可用，本次仅使用书架原文。');
    return [];
  }
}
