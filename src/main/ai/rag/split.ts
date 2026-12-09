import '../observability/bootstrap.ts';
import { createHash } from 'node:crypto';
import { Document } from '@langchain/core/documents';
import type { PageMetadata, RagPage } from './documents.ts';

export type ChunkMetadata = PageMetadata & {
  start: number;
  end: number;
  lineStart: number;
  lineEnd: number;
};
export type RagChunk = Document<ChunkMetadata>;

function splitsPair(text: string, position: number) {
  return /[\uD800-\uDBFF]/.test(text.charAt(position - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(position));
}

function chunkEnd(text: string, start: number, size: number, overlap: number) {
  if (start + size >= text.length) return text.length;
  let end = start + size;
  if (splitsPair(text, end)) end--;

  // Prefer a paragraph, line or sentence boundary without producing tiny fragments.
  const window = text.slice(start, end);
  const minimum = Math.max(Math.ceil(size * 0.65), overlap + 1);
  for (const boundary of [/\r\n\r\n|\n\n|\r\r/g, /\r\n?|\n/g, /[。！？.!?]/g]) {
    let cut = 0;
    for (const match of window.matchAll(boundary)) cut = match.index + match[0].length;
    if (cut >= minimum) return start + cut;
  }
  return end;
}

function lineLocator(text: string) {
  const starts = [0];
  for (const match of text.matchAll(/\r\n?|\n/g)) starts.push(match.index + match[0].length);
  return (offset: number) => {
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (starts[mid] <= offset) low = mid + 1;
      else high = mid;
    }
    return low;
  };
}

export function splitDocuments(
  pages: RagPage[],
  { size = 700, overlap = 150 }: { size?: number; overlap?: number } = {},
): RagChunk[] {
  if (
    !Number.isSafeInteger(size) ||
    size < 2 ||
    !Number.isSafeInteger(overlap) ||
    overlap < 0 ||
    overlap >= size
  ) {
    throw new RangeError('切片长度至少为 2，重叠长度须在 0 到切片长度之间且小于切片长度，两者都须为整数。');
  }

  const chunks = new Map<string, RagChunk>();
  for (const { pageContent: text, metadata } of pages) {
    const { source, version, page } = metadata;
    const lineAt = lineLocator(text);
    let start = 0;
    while (start < text.length) {
      const end = chunkEnd(text, start, size, overlap);
      const pageContent = text.slice(start, end);
      if (pageContent.trim()) {
        const id = createHash('sha256')
          .update(JSON.stringify([source, version, page, start, end]))
          .digest('hex');
        chunks.set(
          id,
          new Document<ChunkMetadata>({
            id,
            pageContent,
            metadata: { ...metadata, start, end, lineStart: lineAt(start), lineEnd: lineAt(end - 1) },
          }),
        );
      }
      if (end === text.length) break;
      start = Math.max(start + 1, end - overlap);
      if (splitsPair(text, start)) start++;
    }
  }
  return [...chunks.values()];
}
