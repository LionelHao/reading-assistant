import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redactPayload } from '../ai/observability/redaction.ts';
import {
  checkedDiscussion,
  checkedWriting,
  ownerSchema,
  storedIdentity,
  writingSession,
  type QualityFiles,
  type QualityRecord,
  type WritingRounds,
} from '../application/discussion-quality.ts';
import { parseQualityLog, projectQuality } from '../application/quality-log.ts';
import type { QualityLogRow } from '../application/quality-log.ts';
import { createQualityQueue } from '../application/quality-queue.ts';

interface Discussions {
  read(id: string): Promise<unknown>;
  wasRemoved(id: string): Promise<boolean>;
}

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function protectNote(note: string) {
  return redactPayload({ note }, []).note === note ? note : '[已隐藏疑似凭据]';
}

// 不同讨论共用一份日志。不能在队列内再次申请讨论锁，否则会与删除讨论互相等待。
const serialize = createQualityQueue();

export function createQualityFiles(directory: string): QualityFiles & {
  rebuild(store: Discussions, writing?: WritingRounds): Promise<void>;
} {
  const log = directory + '.jsonl';
  let discussions: Discussions | undefined;
  let writingRounds: WritingRounds | undefined;

  function path(id: string) {
    if (!storedIdentity.session.safeParse(id).success) throw new Error('无效的讨论标识。');
    return join(directory, id + '.json');
  }

  async function read(id: string) {
    const file = path(id);
    try {
      const value: unknown = JSON.parse(await readFile(file, 'utf8'));
      return value;
    } catch (error) {
      if (missing(error)) return undefined;
      throw new Error('无法读取本机质量标注，请检查文件后重试。');
    }
  }

  async function collect(store: Discussions, previous: Map<string, QualityLogRow>) {
    const rows: QualityLogRow[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -5);
      if (!storedIdentity.session.safeParse(id).success) continue;
      const writing = writingSession.safeParse(id).success;
      if (!writing && (await store.wasRemoved(id))) continue;
      let work: ReturnType<typeof checkedWriting> | undefined;
      if (writing) {
        // 写作被停用或作品暂不可读时沿用已核验的日志，不能把它当作撤回。
        if (writingRounds) {
          try {
            work = checkedWriting(id, writingRounds);
          } catch {
            console.warn('一场写作对话暂时无法核验，已保留已有标注日志。');
          }
        }
        if (!work) {
          for (const row of previous.values()) if (row.session === id) rows.push(row);
          continue;
        }
      }
      // 存储暂时不可读时保留整份旧日志，避免巡查把一次读取失败当作撤回。
      const source = await readFile(path(id), 'utf8');
      const session = work
        ? undefined
        : await store.read(id).catch((error: unknown) => {
            if (missing(error) || error instanceof SyntaxError) return undefined;
            throw error;
          });
      try {
        const discussion = work ?? checkedDiscussion(session, id);
        const record = discussion.load(JSON.parse(source));
        rows.push(...projectQuality(record, previous, null, protectNote));
      } catch {
        // 单份损坏不能使其他讨论的反馈丢失，原存档保留以便恢复。
        console.warn('一场讨论或标注无法核验，已保留原记录并跳过日志补录。');
      }
    }
    return rows;
  }

  async function current(rebuild: boolean) {
    let text: string | undefined;
    try {
      text = await readFile(log, 'utf8');
    } catch (error) {
      if (!missing(error)) throw error;
    }
    let rows: QualityLogRow[] = [];
    if (text !== undefined) {
      try {
        rows = parseQualityLog(text);
      } catch (error) {
        if (!discussions) throw error;
        rebuild = true;
        console.warn('本机标注日志损坏，将从有效标注重新汇总。');
      }
    }
    if (discussions && (rebuild || text === undefined))
      return collect(discussions, new Map(rows.map((row) => [row.id, row])));
    return rows;
  }

  // 两份文件都就绪后才替换。最后一步失败时恢复原存档，进程中断由下次启动校准。
  async function commit(rows: QualityLogRow[], id?: string, record?: QualityRecord) {
    const staged = join(directory, '.write-' + randomUUID());
    const journal = staged + '.log';
    const backup = staged + '.old';
    const temporary = new Set([journal, staged]);
    const options = { mode: 0o600, flag: 'wx' };
    const text = rows.map((row) => JSON.stringify(row) + '\n').join('');
    try {
      await writeFile(journal, text, options);
      if (!id) return await rename(journal, log);
      const file = path(id);
      if (record) await writeFile(staged, JSON.stringify(record), options);
      try {
        await link(file, backup);
        temporary.add(backup);
      } catch (error) {
        if (!missing(error)) throw error;
      }
      if (record) await rename(staged, file);
      else await rm(file, { force: true });
      try {
        await rename(journal, log);
      } catch (error) {
        // 恢复也失败时 .old 仍是唯一的旧版，不把它列入临时文件。
        if (temporary.delete(backup)) await rename(backup, file);
        else await rm(file, { force: true });
        throw error;
      }
    } finally {
      const cleaned = await Promise.allSettled([...temporary].map((name) => rm(name, { force: true })));
      if (cleaned.some((result) => result.status === 'rejected'))
        console.warn('本机质量标注的临时文件未能清理，请检查存储。');
    }
  }

  function update(id?: string, record?: QualityRecord) {
    return serialize(log, async () => {
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const rows = await current(id === undefined);
        const next = rows.filter((row) => row.session !== id);
        if (record) {
          const before = new Map(rows.map((row) => [row.id, row]));
          next.push(...projectQuality(record, before, new Date().toISOString(), protectNote));
        }
        await commit(next, id, record);
      } catch {
        throw new Error('无法更新本机质量标注和日志，请检查存储后重试。');
      }
    });
  }

  return {
    read,
    write: (record) => update(record.session, record),
    async remove(id) {
      if (!ownerSchema.shape.session.safeParse(id).success) throw new Error('无效的讨论标识。');
      await update(id);
    },
    rebuild(store, writing) {
      discussions = store;
      writingRounds = writing;
      return update();
    },
  };
}
