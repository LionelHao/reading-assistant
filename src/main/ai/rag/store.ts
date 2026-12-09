import { mkdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { projectRoot } from './documents.ts';
import type { RagChunk } from './split.ts';

export function openProjectIndex(readOnly = false) {
  const directory = join(projectRoot, '.reading-rag');
  const file = join(directory, 'index.sqlite');
  if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (readOnly && !info) throw new Error('请先运行 npm run rag -- index 或 index --keyword。');
  if (!lstatSync(directory).isDirectory() || (info && (!info.isFile() || info.nlink !== 1)))
    throw new Error('教学索引路径不安全。');
  return new DatabaseSync(file, { readOnly });
}

// FTS5 的默认分词器不会切开连续汉字，显式生成相邻字对，保留英文标识符。
export function tokens(text: string) {
  const words =
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/\p{Script=Han}+|[a-z0-9_]+/gu) ?? [];
  return words.flatMap((word) => {
    if (!/^\p{Script=Han}/u.test(word)) return [word];
    const chars = Array.from(word);
    return chars.length === 1 ? chars : chars.slice(1).map((c, i) => chars[i] + c);
  });
}

export type VectorModel = {
  fingerprint: string;
  embedDocuments: (texts: string[]) => Promise<number[][]>;
  embedQuery: (query: string) => Promise<number[]>;
};
const unitVector = z
  .array(z.number())
  .length(1024)
  .refine((values) => Math.abs(Math.hypot(...values) - 1) < 1e-5);
export function readVector(value: unknown) {
  if (typeof value !== 'string') throw new Error('向量缺失，请重新建库。');
  return unitVector.parse(JSON.parse(value));
}

export async function buildIndex(db: DatabaseSync, chunks: RagChunk[], model?: VectorModel) {
  if (!chunks.length) throw new Error('未找到有效正文，保留原索引。');
  db.exec(`CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY,source TEXT NOT NULL,model TEXT,vector TEXT);
 CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(id UNINDEXED,source UNINDEXED,words);`);
  const vectors = new Map<string, string>();
  const pending = [];
  const cached = db.prepare('SELECT vector FROM chunks WHERE id=? AND model=?');
  for (const chunk of chunks) {
    if (!chunk.id) throw new Error('片段缺少稳定 ID。');
    const previous = model && cached.get(chunk.id, model.fingerprint)?.vector;
    if (typeof previous === 'string') {
      try {
        readVector(previous);
        vectors.set(chunk.id, previous);
        continue;
      } catch (error) {
        // 只重算损坏的缓存，数据库等其他故障仍中止更新。
        if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      }
    }
    if (model) pending.push({ id: chunk.id, text: chunk.pageContent });
  }
  const reused = vectors.size;
  if (model && pending.length) {
    const result = await model.embedDocuments(pending.map((item) => item.text));
    if (result.length !== pending.length) throw new Error('向量数量不匹配。');
    pending.forEach(({ id }, i) => vectors.set(id, JSON.stringify(unitVector.parse(result[i]))));
  }
  // 在开始写事务之前完成所有慢操作。两张表必须同时切换到同一版资料。
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM chunks; DELETE FROM terms;');
    const add = db.prepare('INSERT INTO chunks VALUES(?,?,?,?)');
    const index = db.prepare('INSERT INTO terms VALUES(?,?,?)');
    for (const { id, metadata, pageContent } of chunks) {
      if (!id) throw new Error('片段缺少稳定 ID。');
      add.run(id, metadata.source, model?.fingerprint ?? null, vectors.get(id) ?? null);
      index.run(id, metadata.source, tokens(pageContent).join(' '));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { chunks: chunks.length, embedded: pending.length, reused, mode: model ? 'hybrid' : 'keyword' };
}
