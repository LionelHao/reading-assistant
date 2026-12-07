import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const model = 'bge-m3:latest';
const api = 'http://127.0.0.1:11434/api/';
const batchSize = 24;

/** 同时保留中文双字词和其他语言的词，供向量尚未生成时检索。 */
function terms(text) {
  const tokens = text.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[\p{L}\p{N}]+/gu) || [];
  return tokens.flatMap(token => {
    if (!/^\p{Script=Han}{2,}$/u.test(token)) return [token];
    const chars = [...token];
    return chars.slice(1).map((letter, index) => chars[index] + letter);
  });
}

/** 从可读原文切片，PDF 单独按页保存，文本片段保留原文开头用于回查。 */
function chunks(body) {
  return (body.pages || [body.text || '']).flatMap((source, index) => {
    const result = [];
    for (let from = 0; from < source.length; from += 550) {
      const text = source.slice(from, from + 700).trim();
      if (text) result.push({ page: body.pages ? index + 1 : null, text });
    }
    return result;
  });
}

/** 调用本机嵌入接口，所有向量先归一化，供余弦相似度比较。 */
async function embed(input, signal) {
  const response = await fetch(api + 'embed', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input, truncate: false }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw new Error('本机向量模型暂不可用。');
  const { embeddings } = await response.json();
  if (!Array.isArray(embeddings) || embeddings.length !== input.length) throw new Error('向量返回不完整。');
  return embeddings.map(values => {
    if (values.length !== 1024) throw new Error('向量模型尺寸不匹配。');
    const length = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
    if (!Number.isFinite(length) || length === 0) throw new Error('无效的向量结果。');
    return new Float32Array(values.map(value => value / length));
  });
}

/** 区分本机服务未就绪和模型未安装，并返回实际安装模型的标识。 */
async function embeddingDependency() {
  try {
    const response = await fetch(api + 'tags', { signal: AbortSignal.timeout(2500) });
    if (!response.ok) return { state: 'offline' };
    const { models } = await response.json();
    const digest = models.find(entry => entry.name === model)?.digest;
    return digest ? { state: 'ready', digest } : { state: 'missing' };
  } catch {
    return { state: 'offline' };
  }
}

/** 结合向量及关键词命中，保留证据所在的原始资料与页码。 */
export function createShelfSearch(path, library) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS snippets(
      id INTEGER PRIMARY KEY, document TEXT NOT NULL, title TEXT NOT NULL,
      page INTEGER, text TEXT NOT NULL, vector BLOB
    );
    CREATE INDEX IF NOT EXISTS snippets_document ON snippets(document);
    CREATE VIRTUAL TABLE IF NOT EXISTS keywords USING fts5(title, body);
    CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  let registering = Promise.resolve();
  let embedding;
  let dirty = false;
  let digest = null;

  /** 给新资料建立关键词索引，复用已有版本的正文片段。 */
  async function registerDocuments() {
    const { items } = await library.list();
    const retained = new Set(items.map(item => item.id));
    const stale = db.prepare('SELECT id FROM documents').all().filter(({ id }) => !retained.has(id));
    if (stale.length) {
      const removeKeywords = db.prepare('DELETE FROM keywords WHERE rowid IN (SELECT id FROM snippets WHERE document=?)');
      const removeSnippets = db.prepare('DELETE FROM snippets WHERE document=?');
      const removeDocument = db.prepare('DELETE FROM documents WHERE id=?');
      db.exec('BEGIN');
      try {
        for (const { id } of stale) {
          removeKeywords.run(id);
          removeSnippets.run(id);
          removeDocument.run(id);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    const exists = db.prepare('SELECT 1 FROM documents WHERE id=?');
    const entry = db.prepare('INSERT INTO snippets(document,title,page,text) VALUES(?,?,?,?)');
    const insertKeywords = db.prepare('INSERT INTO keywords(rowid,title,body) VALUES(?,?,?)');
    const doc = db.prepare('INSERT INTO documents VALUES(?)');
    for (const item of items) {
      if (exists.get(item.id)) continue;
      const contents = await library.text(item.id).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!contents) continue;
      const { body } = contents;
      const parts = chunks(body);
      db.exec('BEGIN');
      try {
        for (const part of parts) {
          const row = entry.run(item.id, item.title, part.page, part.text).lastInsertRowid;
          insertKeywords.run(row, terms(item.title).join(' '), terms(part.text).join(' '));
        }
        doc.run(item.id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  /** 在后台分批写入向量。导入、阅读和已有关键词检索可继续使用。 */
  async function updateVectors() {
    const current = (await embeddingDependency()).digest;
    if (!current) {
      digest = null;
      return;
    }
    const previous = db.prepare("SELECT value FROM metadata WHERE key='model'").get()?.value;
    if (current !== previous) {
      db.exec('UPDATE snippets SET vector=NULL');
      db.prepare("INSERT OR REPLACE INTO metadata VALUES('model', ?)").run(current);
    }
    digest = current;
    const pending = db.prepare('SELECT id,title,text FROM snippets WHERE vector IS NULL ORDER BY id DESC LIMIT ?');
    const save = db.prepare('UPDATE snippets SET vector=? WHERE id=? AND title=? AND text=?');
    for (let batch = pending.all(batchSize); batch.length; batch = pending.all(batchSize)) {
      const vectors = await embed(batch.map(row => row.title + '\n' + row.text));
      for (const [index, row] of batch.entries()) save.run(vectors[index], row.id, row.title, row.text);
    }
  }

  /** 排队注册新增资料，同时合并正在进行的向量补建。 */
  function refresh() {
    const registered = registering.then(registerDocuments);
    registering = registered.catch(() => {});
    dirty = true;
    if (!embedding) {
      embedding = (async () => {
        while (dirty) {
          dirty = false;
          await registering;
          await updateVectors();
        }
      })().catch(() => { digest = null; }).finally(() => { embedding = null; });
    }
    return registered;
  }

  /** 按资料范围检索。关键词和向量各贡献排名，按文档限制同源片段。 */
  async function search(query, { only, exclude, limit = 5, signal, semantic = true } = {}) {
    await registering;
    signal?.throwIfAborted();
    const scope = only ? 's.document=?' : exclude ? 's.document<>?' : '1';
    const args = only || exclude ? [only || exclude] : [];
    const words = [...new Set(terms(query))].slice(0, 60);
    const ranking = new Map();
    if (words.length) {
      const expression = words.map(word => `"${word}"`).join(' OR ');
      const hits = db.prepare(`SELECT s.id FROM keywords JOIN snippets s ON s.id=keywords.rowid
        WHERE keywords MATCH ? AND ${scope} ORDER BY bm25(keywords, 3, 1) LIMIT 30`).all(expression, ...args);
      hits.forEach(({ id }, index) => ranking.set(id, 1 / (35 + index)));
    }
    if (semantic && digest) {
      const rows = db.prepare(`SELECT s.id,s.vector FROM snippets s WHERE s.vector IS NOT NULL AND ${scope}`).all(...args);
      if (rows.length) {
        const vector = await embed([query], signal).then(([result]) => result, () => null);
        signal?.throwIfAborted();
        if (vector) {
          const ranked = rows.map(row => {
            const available = new Float32Array(row.vector.buffer, row.vector.byteOffset, vector.length);
            const score = available.reduce((sum, value, index) => sum + value * vector[index], 0);
            return { id: row.id, score };
          }).filter(row => row.score >= 0.38).sort((a, b) => b.score - a.score).slice(0, 30);
          ranked.forEach(({ id }, index) => ranking.set(id, (ranking.get(id) || 0) + 1 / (35 + index)));
        }
      }
    }
    const results = [];
    const perDoc = new Map();
    const read = db.prepare('SELECT document,title,page,text FROM snippets WHERE id=?');
    for (const [id] of [...ranking].sort((a, b) => b[1] - a[1])) {
      const row = read.get(id);
      if (!row) continue;
      const count = perDoc.get(row.document) || 0;
      if (!only && count >= 2) continue;
      perDoc.set(row.document, count + 1);
      results.push({ kind: 'library', ...row });
      if (results.length === limit) break;
    }
    return results;
  }

  /** 返回索引覆盖量，供验证和应用状态反馈。 */
  function status() {
    const row = db.prepare('SELECT count(*) AS total,count(vector) AS indexed FROM snippets').get();
    return { ...row, mode: digest ? 'hybrid' : 'lexical' };
  }

  async function checkDependency() {
    const result = await embeddingDependency();
    if (result.state === 'ready' && result.digest !== digest) void refresh().catch(() => {});
    return { state: result.state, model, ...status() };
  }

  return { refresh, search, status, checkDependency };
}
