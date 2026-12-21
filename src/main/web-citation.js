import { citationNumbers } from '../shared/citations.js';
import { publicWebUrl } from './public-web-url.js';

const sha256 = /^[0-9a-f]{64}$/u;

/** CloudReference on older phones keeps only the URL, number, title, excerpt and optional start. */
export function webCitationSnapshot(source) {
  const { number, title, text, url, retrievedAt, publishedAt, contentHash, sourceStart, sourceEnd } = source;
  if (!Number.isSafeInteger(number) || number < 1 ||
      typeof title !== 'string' || !title.trim() || title.length > 1024 ||
      typeof text !== 'string' || !text.trim() || text.length > 600) {
    throw new Error('网页引用缺少有效的编号、标题或短摘录。');
  }
  const link = publicWebUrl(url).href;
  for (const date of [retrievedAt, publishedAt]) {
    if (date !== undefined && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T[\d:.+Z-]+)?$/u.test(date) ||
        !Number.isFinite(Date.parse(date)))) throw new Error('网页引用日期无效。');
  }
  if (contentHash !== undefined && (typeof contentHash !== 'string' || !sha256.test(contentHash))) {
    throw new Error('网页引用版本无效。');
  }
  if ([sourceStart, sourceEnd].some(offset => offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) ||
      (sourceStart !== undefined && sourceEnd !== undefined && sourceEnd - sourceStart !== text.length)) {
    throw new Error('网页摘录位置无效。');
  }
  return {
    kind: 'web', number, title, text, url: link,
    ...(retrievedAt !== undefined && { retrievedAt }), ...(publishedAt !== undefined && { publishedAt }),
    ...(contentHash !== undefined && { contentHash }), ...(sourceStart !== undefined && { sourceStart }),
    ...(sourceEnd !== undefined && { sourceEnd }),
  };
}

/** Project only retained citations. Transient search results and provider metadata never join the snapshot. */
export function sourcesForTransfer(turn) {
  const used = citationNumbers(typeof turn.reply === 'string' ? turn.reply : '');
  return turn.sources.flatMap(source => {
    // Personal reading access does not authorize publishing the retrieved excerpts.
    if (source?.memory || source?.localOnly) return [];
    if (source?.kind !== 'web') return [source];
    return used.has(source.number) ? [webCitationSnapshot(source)] : [];
  });
}
