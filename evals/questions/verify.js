import { readFileSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { fingerprint } from '../companions/dataset.js';
import { loadSuite, suiteHash, volumes } from '../companions/comprehensive/dataset.js';
import { createReviewIO, questionFields } from './state.js';

// Rebuild the browser's export from today's sources. Never apply the contents of an annotation.
export function checkNotes(path) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw Error('请选择不超过 16 MiB 的交接单文件。');
  const source = readFileSync(path, 'utf8');
  let file;
  try {
    file = JSON.parse(source);
  } catch {
    throw Error('交接单不是有效的 JSON。');
  }
  if (
    file?.format !== 'question-review-notes/v1' ||
    file.suite !== '040' ||
    file.hash !== suiteHash ||
    typeof file.volume !== 'string' ||
    !Object.hasOwn(volumes, file.volume) ||
    !Array.isArray(file.notes) ||
    !file.notes.length ||
    file.notes.length > 2000
  )
    throw Error('交接单格式、题库版本、卷别或意见数量不符。请使用当前题册的交接单。');
  const cases = loadSuite()
    .filter((c) => c.volume === file.volume)
    .map((c) => ({ ...c, proof: fingerprint(c) }));
  const io = createReviewIO({ suite: '040', hash: suiteHash, volume: file.volume, cases }, questionFields);
  const notes = file.notes.map((note, i) => {
    if (!note || typeof note !== 'object') throw Error('批注格式错误。');
    const { id, path, kind, body, quote, start } = note;
    return { id, path, kind, body, quote, start, key: i + 1, chosen: true };
  });
  const expected = io.handoff({ id: notes[0].id, tab: 0, notes, keep: [], drafts: [] });
  if (!isDeepStrictEqual(expected, file)) throw Error('题目指纹、对照组或交接字段不符。');
  return {
    name: volumes[file.volume],
    count: notes.length,
    questions: new Set(notes.map((n) => n.id)).size,
    removals: notes.filter((n) => n.kind === 'remove').length,
  };
}
