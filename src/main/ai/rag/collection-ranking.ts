import type { Source } from '../../domain/reading.ts';
import { fuseLists } from './hybrid.ts';

// A clipped quotation can have Markdown front matter, a heading and quotation markers.
// Keep every line of commentary: a note with its own analysis is independent evidence.
function passageKey(text: string) {
  return text
    .normalize('NFC')
    .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, '')
    .replace(/^(?:\s*#{1,6}[ \t]+[^\n]+\n)+/u, '')
    .replace(/^\s*>[ \t]?/gmu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Scores of the two local indexes use different scales. Combine their ranks;
 * coincident passages receive both votes and retain the shelf's original locator. */
export function rankCollection(shelf: Source[], notes: Source[]): Source[] {
  if (!shelf.length) return notes;
  if (!notes.length) return shelf;
  const sources = [...shelf, ...notes];
  const passages = new Map<string, number>();
  const shelfRanks = shelf.map((source, index) => {
    const key = passageKey(source.text);
    if (key && !passages.has(key)) passages.set(key, index);
    return index;
  });
  const noteRanks = notes.map(
    (source, index) => passages.get(passageKey(source.text)) ?? shelf.length + index,
  );
  return fuseLists([shelfRanks, noteRanks], 60).map(({ id }) => sources[id]);
}
