import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  headerSchema,
  pendingDeletionSchema,
  storedQuestion,
  storedResearch,
  storedReview,
  validated,
} from '../application/reflection-input.ts';
import type { ReflectionState } from '../domain/reflection-records.ts';
import { retainResearch } from '../domain/research-records.ts';

function decode(value: unknown): unknown {
  if (typeof value !== 'string') throw Error('思想回顾数据不可读。');
  try {
    return JSON.parse(value);
  } catch {
    throw Error('思想回顾记录损坏，请保留本机数据。');
  }
}

// This database is independent of the replaceable search index. Each question
// or review is written on its own, with the revision and deletion tombstones
// in the very same transaction.
export function reflectionDatabase(file: string) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  function transaction<T>(action: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  try {
    if (file !== ':memory:') chmodSync(file, 0o600);
    db.exec('PRAGMA busy_timeout=1500; PRAGMA secure_delete=ON');
    transaction(() => {
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      if (version !== 0 && version !== 1) throw Error('请使用支持此思想回顾数据库的版本。');
      db.exec(
        'CREATE TABLE IF NOT EXISTS pending_deletions(session TEXT PRIMARY KEY, selection TEXT NOT NULL) STRICT',
      );
      // Remain compatible with v1 readers. Their strict question/review schemas
      // must never see a research entry or an additional property.
      db.exec(
        'CREATE TABLE IF NOT EXISTS research_projects(question_id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT',
      );
      if (version === 1) return;
      db.exec(`
        CREATE TABLE header(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL) STRICT;
        INSERT INTO header VALUES(1,'{"revision":0,"settings":{"questions":false,"reviews":false},"marks":[],"removed":[]}');
        CREATE TABLE records(kind TEXT NOT NULL CHECK(kind IN('questions','reviews')),id TEXT NOT NULL,
           data TEXT NOT NULL,PRIMARY KEY(kind,id)) STRICT;
        CREATE TABLE receipts(path TEXT PRIMARY KEY, oid TEXT NOT NULL) STRICT;
        PRAGMA user_version=1;
      `);
    });
    const header = db.prepare('SELECT data FROM header WHERE id=1');
    const readHeader = () => validated(headerSchema, decode(header.get()?.data));
    const list = db.prepare('SELECT kind,id,data FROM records ORDER BY rowid DESC');
    const listResearch = db.prepare('SELECT question_id,data FROM research_projects ORDER BY rowid DESC');
    const putResearch = db.prepare(
      'INSERT INTO research_projects VALUES(?,?) ON CONFLICT(question_id) DO UPDATE SET data=excluded.data',
    );
    const removeResearch = db.prepare('DELETE FROM research_projects WHERE question_id=?');
    const update = db.prepare("UPDATE header SET data=? WHERE id=1 AND json_extract(data,'$.revision')=?");
    const put = db.prepare(
      'INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data',
    );
    const remove = db.prepare('DELETE FROM records WHERE kind=? AND id=?');
    const cancel = db.prepare('DELETE FROM pending_deletions WHERE session=?');
    const receipt = db.prepare('SELECT oid FROM receipts WHERE path=?');
    const record = db.prepare(
      'INSERT INTO receipts VALUES(?,?) ON CONFLICT(path) DO UPDATE SET oid=excluded.oid',
    );
    function read(): ReflectionState {
      return transaction(() => {
        const meta = readHeader();
        const state: ReflectionState = { ...meta, questions: [], reviews: [], research: [] };
        for (const row of list.all()) {
          const data = decode(row.data);
          if (row.kind === 'questions') {
            const question = validated(storedQuestion, data);
            if (row.id !== question.id) throw Error('问题标识不一致。');
            state.questions.push(question);
          } else {
            const review = validated(storedReview, data);
            if (row.id !== review.id) throw Error('回顾标识不一致。');
            state.reviews.push(review);
          }
        }
        const projects = listResearch.all().map((row) => {
          const project = validated(storedResearch, decode(row.data));
          if (row.question_id !== project.questionId) throw Error('研究标识不一致。');
          return project;
        });
        // An older build may have removed a review or question while rolled back.
        state.research = retainResearch(
          projects,
          new Set(state.questions.map((q) => q.id)),
          new Set(state.reviews.map((r) => r.id)),
        );
        return state;
      });
    }
    function commit(before: ReflectionState, next: ReflectionState, deletedSession?: string) {
      if (before === next) return;
      transaction(() => {
        const data = {
          settings: next.settings,
          marks: next.marks,
          removed: next.removed,
          revision: before.revision + 1,
        };
        if (update.run(JSON.stringify(validated(headerSchema, data)), before.revision).changes !== 1)
          throw Error('记录已变化，请刷新后重试。');
        for (const kind of ['questions', 'reviews'] as const) {
          const old = new Map(before[kind].map((item) => [item.id, item]));
          for (const item of next[kind]) {
            if (old.get(item.id) !== item) put.run(kind, item.id, JSON.stringify(item));
            old.delete(item.id);
          }
          for (const id of old.keys()) remove.run(kind, id);
        }
        const prior = new Map(before.research.map((p) => [p.questionId, p]));
        for (const project of next.research) {
          if (prior.get(project.questionId) !== project)
            putResearch.run(project.questionId, JSON.stringify(validated(storedResearch, project)));
          prior.delete(project.questionId);
        }
        for (const id of prior.keys()) removeResearch.run(id);
        if (deletedSession && cancel.run(deletedSession).changes !== 1)
          throw Error('删除记录已变化，请重新核对。');
      });
    }
    function receiptFor(path: string) {
      const row = receipt.get(path);
      if (!row) return null;
      if (typeof row.oid !== 'string' || !/^[0-9a-f]{40}$/u.test(row.oid)) throw Error('同步回执无效。');
      return row.oid;
    }
    return {
      read,
      commit,
      pendingDeletions() {
        return db
          .prepare('SELECT session,selection FROM pending_deletions')
          .all()
          .map((row) => {
            const selection = validated(pendingDeletionSchema, decode(row.selection));
            if (row.session !== selection.session) throw Error('删除记录不一致。');
            return selection;
          });
      },
      prepareDeletion(session: string, questions: string[], reviews: string[], revision: number) {
        // Journal only the confirmed cleanup IDs. Never persist an approval token.
        const result = db
          .prepare(
            "INSERT INTO pending_deletions SELECT ?,? FROM header WHERE id=1 AND json_extract(data,'$.revision')=?",
          )
          .run(session, JSON.stringify({ session, questions, reviews }), revision);
        if (result.changes !== 1) throw Error('删除影响已变化，请重新核对。');
      },
      cancelDeletion(session: string) {
        cancel.run(session);
      },
      receiptFor,
      hints() {
        const { marks, removed } = readHeader();
        return { marks, removed };
      },
      recordReceipt(path: string, oid: string) {
        record.run(path, oid);
      },
      revision() {
        return readHeader().revision;
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
