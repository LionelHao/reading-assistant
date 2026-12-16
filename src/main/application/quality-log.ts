import { z } from 'zod';
import {
  storedIdentity,
  storedOverall,
  storedReply,
  validReasons,
  writingSession,
} from './discussion-quality.ts';
import type { QualityRecord } from './discussion-quality.ts';

const time = z.iso.datetime().nullable();
const metadata = {
  version: z.literal(1),
  id: z.string(),
  ...storedIdentity,
  revision: z.int().positive(),
  createdAt: time,
  updatedAt: time,
};
const rowSchema = z.union([storedReply.extend(metadata), storedOverall.extend(metadata)]);
export type QualityLogRow = z.infer<typeof rowSchema>;

/** 一行一条当前标注。巡查和恢复都不接受半份文件，也不把解析错误中的原文带出。 */
export function parseQualityLog(text: string): QualityLogRow[] {
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === '') lines.pop();
  const seen = new Set<string>();
  return lines.map((line, index) => {
    const invalid = new Error('本机标注日志第 ' + (index + 1) + ' 行无效或重复。');
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw invalid;
    }
    const parsed = rowSchema.safeParse(raw);
    if (!parsed.success) throw invalid;
    const row = parsed.data;
    if (
      row.id !== row.session + ':' + row.target ||
      !validReasons(row.document, row) ||
      (row.document === 'writing') !== writingSession.safeParse(row.session).success ||
      (row.document === 'writing' &&
        ('range' in row ? row.range : [row.target]).some((id) => !z.uuid().safeParse(id).success)) ||
      seen.has(row.id) ||
      (row.createdAt !== null && row.updatedAt === null) ||
      ('range' in row && row.round < new Set(row.range.map((id) => id.split('/')[0])).size)
    )
      throw invalid;
    seen.add(row.id);
    return row;
  });
}

/** 044 的版本按讨论递增，巡查只关心每条实际变化的版本和时间。旧数据没有可靠时间。 */
export function projectQuality(
  record: QualityRecord,
  previous: ReadonlyMap<string, QualityLogRow>,
  now: string | null,
  protectNote: (note: string) => string,
): QualityLogRow[] {
  const { version, document, session, revision } = record;
  return record.entries.map((entry) => {
    const id = session + ':' + entry.target;
    const old = previous.get(id);
    const note = protectNote(entry.note);
    if (
      old &&
      old.document === document &&
      old.revision <= revision &&
      old.rating === entry.rating &&
      old.note === note &&
      JSON.stringify(old.reasons) === JSON.stringify(entry.reasons) &&
      (!('range' in entry) ||
        ('range' in old &&
          old.round === entry.round &&
          JSON.stringify(old.range) === JSON.stringify(entry.range)))
    )
      return old;
    return {
      version,
      id,
      document,
      session,
      revision,
      createdAt: old && old.document === document ? old.createdAt : now,
      updatedAt: now,
      ...entry,
      note,
    };
  });
}
