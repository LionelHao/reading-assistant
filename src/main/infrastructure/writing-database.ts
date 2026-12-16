import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  workSchema,
  revisionSchema,
  sources,
  validated,
  turnSchema,
  type Work,
} from '../application/writing-input.ts';
import type { WritingStore } from '../application/writing-ports.ts';
import { requireCurrent } from '../domain/writing.ts';

function decode(value: unknown): unknown {
  if (typeof value !== 'string') throw Error('本机稿件格式异常。');
  return JSON.parse(value);
}
const summary = revisionSchema
  .omit({ body: true, createdAt: true })
  .extend({ id: z.uuid(), projectId: z.uuid().nullable(), excerpt: z.string(), updatedAt: z.string() });
const metadata = z.strictObject({ id: z.uuid(), value: z.string() });

export function openWritingDatabase(path: string): WritingStore {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  function transaction<T>(fn: () => T) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function storedWork(id: string): Work {
    const row = db.prepare('SELECT payload FROM work WHERE id=?').get(id);
    if (!row) throw Error('找不到这篇作品。');
    const work = validated(workSchema, decode(row.payload));
    if (work.id !== id) throw Error('稿件归属不一致。');
    return work;
  }
  function read(id: string): Work {
    const work = storedWork(id);
    work.revisions = db
      .prepare('SELECT payload FROM revision WHERE work=? ORDER BY version')
      .all(id)
      .map((r) => validated(revisionSchema, decode(r.payload)));
    const partial = db.prepare('SELECT payload FROM progress WHERE work=?').get(id);
    if (partial) {
      const turn = validated(turnSchema, decode(partial.payload));
      const last = work.turns.at(-1);
      if (last?.id !== turn.id || last.state !== 'streaming') throw Error('未完成的发言与稿件不一致。');
      Object.assign(last, turn);
    }
    return work;
  }
  // Whole turns are committed only at boundaries. Streaming does not rewrite past manuscripts.
  function put(work: Work, expected: number | null) {
    const { id, title, body, phase, version, updatedAt, projectId, idea } = work;
    const digest = JSON.stringify({
      id,
      title,
      phase,
      version,
      updatedAt,
      projectId,
      excerpt: (body || idea).trim().slice(0, 150),
    });
    const payload = JSON.stringify({ ...work, revisions: [] });
    if (expected === null) {
      db.prepare('INSERT INTO work VALUES(?,?,?,?,?)').run(id, version, updatedAt, digest, payload);
    } else {
      const result = db
        .prepare('UPDATE work SET version=?, updated=?, summary=?, payload=? WHERE id=? AND version=?')
        .run(version, updatedAt, digest, payload, id, expected);
      if (!result.changes) throw Error('稿件已更新，请重新打开。');
    }
    const last = db.prepare('SELECT MAX(version) AS version FROM revision WHERE work=?').get(id)?.version;
    for (const revision of work.revisions) {
      if (typeof last === 'number' && revision.version <= last) continue;
      db.prepare('INSERT INTO revision VALUES(?,?,?)').run(id, revision.version, JSON.stringify(revision));
    }
    db.prepare('DELETE FROM progress WHERE work=?').run(id);
  }
  try {
    chmodSync(path, 0o600);
    if (![0, 1].some((v) => v === db.prepare('PRAGMA user_version').get()?.user_version))
      throw Error('写作库来自更高版本。');
    db.exec(`PRAGMA foreign_keys = ON;
   CREATE TABLE IF NOT EXISTS work(id TEXT PRIMARY KEY,version INTEGER,updated TEXT,summary TEXT,payload TEXT);
   CREATE TABLE IF NOT EXISTS revision(work TEXT REFERENCES work(id),version INTEGER,payload TEXT,PRIMARY KEY(work,version));
   CREATE TABLE IF NOT EXISTS progress(work TEXT PRIMARY KEY REFERENCES work(id),payload TEXT);
   CREATE TABLE IF NOT EXISTS metadata(id TEXT PRIMARY KEY,kind TEXT,value TEXT);
   CREATE TABLE IF NOT EXISTS publication(work TEXT PRIMARY KEY REFERENCES work(id),payload TEXT);
   CREATE TABLE IF NOT EXISTS published(work TEXT PRIMARY KEY REFERENCES work(id),payload TEXT);
   PRAGMA user_version=1;`);
    // A restart never restarts a paid generation.
    transaction(() => {
      for (const row of db
        .prepare("SELECT id FROM work WHERE json_extract(payload,'$.turns[#-1].state')='streaming'")
        .all()) {
        const w = read(z.uuid().parse(row.id));
        const last = w.turns.at(-1);
        if (last) {
          last.state = 'interrupted';
          last.error = '上次生成中断，已保留收到的文字。';
          put(w, w.version);
        }
      }
    });
  } catch (e) {
    db.close();
    throw e;
  }
  const entries = (key: string) =>
    db
      .prepare('SELECT id,value FROM metadata WHERE kind=? ORDER BY rowid DESC')
      .all(key)
      .map((r) => validated(metadata, r));
  function readSources() {
    const row = db.prepare("SELECT value FROM metadata WHERE id='sources'").get();
    return row ? validated(sources, decode(row.value)) : [];
  }
  return {
    read,
    // 标注只核验已提交的轮次，不加载历史稿件和流式输出。
    readTurns: (id) => storedWork(id).turns,
    list: () => ({
      works: db
        .prepare('SELECT summary FROM work ORDER BY updated DESC,rowid DESC')
        .all()
        .map((r) => validated(summary, decode(r.summary))),
      ideas: entries('idea').map(({ id, value }) => ({ id, text: value })),
      projects: entries('project').map(({ id, value }) => ({ id, name: value })),
      sources: readSources(),
    }),
    add(kind, value) {
      db.prepare('INSERT INTO metadata VALUES(?,?,?)').run(randomUUID(), kind, value);
    },
    save(work, expected) {
      transaction(() => put(work, expected));
    },
    progress(id, turn) {
      db.prepare('INSERT OR REPLACE INTO progress VALUES(?,?)').run(id, JSON.stringify(turn));
    },
    setSources(next) {
      transaction(() => {
        db.prepare("INSERT OR REPLACE INTO metadata VALUES('sources','sources',?)").run(JSON.stringify(next));
        for (const row of db
          .prepare("SELECT id FROM work WHERE json_array_length(payload,'$.materials')>0")
          .all()) {
          const work = read(z.uuid().parse(row.id));
          const keep = work.materials.filter((m) => next.includes(m.source));
          if (keep.length !== work.materials.length) {
            work.materials = keep;
            put(work, work.version);
          }
        }
      });
    },
    load(id) {
      const row = db.prepare('SELECT payload FROM publication WHERE work=?').get(id);
      return row ? decode(row.payload) : null;
    },
    persist(id, value) {
      db.prepare('INSERT OR REPLACE INTO publication VALUES(?,?)').run(id, JSON.stringify(value));
    },
    published(id, version) {
      transaction(() => {
        const w = read(id);
        requireCurrent(w, version);
        if (w.phase !== 'final') throw Error('只能发布当前定稿。');
        w.phase = 'published';
        w.updatedAt = new Date().toISOString();
        w.version++;
        w.revisions.push({
          version: w.version,
          title: w.title,
          body: w.body,
          phase: w.phase,
          createdAt: w.updatedAt,
        });
        db.prepare('INSERT OR REPLACE INTO published VALUES(?,?)').run(
          id,
          JSON.stringify({ id, version, title: w.title, body: w.body }),
        );
        put(w, version);
      });
    },
    publishedWorks() {
      return db
        .prepare('SELECT payload FROM published')
        .all()
        .map((r) =>
          validated(
            revisionSchema.pick({ title: true, version: true, body: true }).extend({ id: z.uuid() }),
            decode(r.payload),
          ),
        );
    },
    close: () => db.close(),
  };
}
