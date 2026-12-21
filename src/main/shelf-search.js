import { validVector, documentProgress } from './infrastructure/shelf-index.ts';
import { cosine } from './ai/rag/hybrid.ts';
import { cachedHints } from './ai/rag/readonly-chapters.ts';
import { chooseEvidence, queryVectors, shelfRanks, shelfReranker } from './ai/rag/shelf-ranking.ts';
import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildBookStructure, matchBookSection, readBookOutline } from './book-structure.js';

const model = 'bge-m3:latest';
const api = 'http://127.0.0.1:11434/api/';
const batchSize = 24;
const bookIndexVersion = 2;
const activeSnippets = 'snippets s JOIN documents d ON d.id=s.document AND d.active_generation=s.generation';
const chapterTitle = /^(?:第\s*[〇零一二两三四五六七八九十百千万\d]+\s*章|chapter\s+\d+|\d+\s+\p{L}|附录|appendix\b)/iu;
const ancillary = /^(?:封面|扉页|封底|版权|数字版权|作译者|作者介绍|译者介绍|目录|目次|前言|序言|译者序|致谢|参考文献|参考资料|索引|连接图灵|看完了|O[’']Reilly|contents|copyright|preface|foreword|acknowledg|bibliography|references|index\b)/iu;
const normalizeSearch = text => text.normalize('NFKC').toLowerCase();

/** 同时保留中文双字词和其他语言的词，供向量尚未生成时检索。 */
function terms(text) {
  const tokens = normalizeSearch(text).match(/\p{Script=Han}+|[\p{L}\p{N}]+/gu) || [];
  function hanTerms(token) {
    if (!/^\p{Script=Han}{2,}$/u.test(token)) return [token];
    const chars = [...token];
    return chars.slice(1).map((letter, index) => chars[index] + letter);
  }
  return tokens.flatMap(token => {
    if (/^\p{Script=Han}+$/u.test(token) || !/\p{Script=Han}/u.test(token)) return hanTerms(token);
    // 兼容已有索引的混写词，也把「softmax函数」索引为独立的中英文词。
    const parts = token.match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu);
    return [token, ...parts.flatMap(hanTerms)];
  });
}

function queryTerms(text) {
  const request = text.replace(/(?:请[^，。？]{0,6}引用原文|请指出原文|本书(?:那里|哪里)解释|请给出处|这本书|作者|本书|书里|原文|怎么|如何|为什么|叫什么|请找出|分别)/gu, ' ');
  return new Set(terms(request).filter(word => word.length > 1 && !/^\d+$/u.test(word)));
}

function wordCoverage(words, text) {
  const available = new Set(terms(text));
  return [...words].filter(word => available.has(word)).length;
}

function rawConfident(query, candidates) {
  const raw = candidates.slice(0, 2);
  const words = queryTerms(query);
  const technical = [...words].filter(word => /^[a-z][a-z0-9]{2,}$/u.test(word) &&
    !/^(?:the|and|how|what|why|with|for|this|from|book)$/u.test(word));
  return raw.some(({ source }) => {
    const bodyWords = new Set(terms(source.text));
    const covered = [...words].filter(word => bodyWords.has(word)).length;
    // 明确术语必须出现在正文中，正文对自由改述则需要覆盖足够多的要点。
    if (technical.length && covered >= Math.min(2, words.size) && technical.every(word => bodyWords.has(word))) return true;
    return !technical.length && covered >= 2 && covered >= Math.ceil(words.size * 0.48);
  });
}

function similarity(left, right) {
  return left.reduce((sum, value, index) => sum + value * right[index], 0);
}

async function waitForLocalSearch(pending, signal) {
  if (!signal) return pending;
  signal.throwIfAborted();
  let abort;
  try {
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** 从可读原文切片，PDF 单独按页保存，文本片段保留原文开头用于回查。 */
function chunks(body, kind) {
  return (body.pages || [body.text || '']).flatMap((source, index) => {
    const result = [];
    for (let from = 0; from < source.length; from += 550) {
      const raw = source.slice(from, from + 700);
      const text = raw.trim();
      if (!text) continue;
      const part = { page: body.pages ? index + 1 : null, text };
      if (kind === 'epub') {
        part.sourceStart = from + raw.indexOf(text);
        part.sourceEnd = part.sourceStart + text.length;
      }
      result.push(part);
    }
    return result;
  });
}

/** 调用本机嵌入接口，所有向量先归一化，供余弦相似度比较。 */
async function embed(input, signal, timeout = signal ? 15_000 : 45_000) {
  const response = await fetch(api + 'embed', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input, truncate: false }),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error('本机向量模型暂不可用。');
  const { embeddings, model: returned } = await response.json();
  if (returned && returned !== model) throw new Error('向量模型不匹配。');
  if (!Array.isArray(embeddings) || embeddings.length !== input.length) throw new Error('向量返回不完整。');
  return embeddings.map(values => {
    if (!Array.isArray(values) || values.length !== 1024 || !values.every(Number.isFinite)) throw new Error('向量模型尺寸不匹配。');
    const length = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
    if (!Number.isFinite(length) || length === 0) throw new Error('无效的向量结果。');
    return new Float32Array(values.map(value => value / length));
  });
}

/** 区分本机服务未就绪和模型未安装，并返回实际安装模型的标识。 */
async function embeddingDependency(signal) {
  try {
    const timeout = AbortSignal.timeout(2500);
    const response = await fetch(api + 'tags', {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error',
    });
    if (!response.ok) return { state: 'offline' };
    const { models } = await response.json();
    const digest = models.find(entry => entry.name === model)?.digest;
    return typeof digest === 'string' && digest.trim() ? { state: 'ready', digest } : { state: 'missing' };
  } catch {
    return { state: 'offline' };
  }
}

/** 结合向量及关键词命中，保留证据所在的原始资料与页码。 */
export function createShelfSearch(path, library, options = {}) {
  const readOnly = options.readOnly === true;
  if (!readOnly) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { readOnly });
  try {
    return openShelf(db, library, options, readOnly);
  } catch (error) {
    // Old databases have to be migrated by the desktop writer first.
    db.close();
    throw error;
  }
}

function openShelf(db, library, options, readOnly) {
  if (!readOnly) db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY, active_generation INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS snippets(
      id INTEGER PRIMARY KEY, document TEXT NOT NULL, title TEXT NOT NULL,
      page INTEGER, text TEXT NOT NULL, vector BLOB
    );
    CREATE INDEX IF NOT EXISTS snippets_document ON snippets(document);
    CREATE VIRTUAL TABLE IF NOT EXISTS keywords USING fts5(title, body);
    CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS book_sections(
      document TEXT NOT NULL, generation INTEGER NOT NULL, id INTEGER NOT NULL, parent INTEGER,
      title TEXT NOT NULL, path TEXT NOT NULL, page INTEGER NOT NULL, page_offset INTEGER, origin TEXT NOT NULL,
      PRIMARY KEY(document, generation, id)
    );
    CREATE TABLE IF NOT EXISTS book_index_jobs(
      document TEXT PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS book_note_vectors(
      document TEXT PRIMARY KEY, signature TEXT NOT NULL, vectors BLOB NOT NULL
    );
  `);
  function transaction(work) {
    db.exec('BEGIN');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  if (!readOnly) transaction(() => {
    if (!db.prepare('PRAGMA table_info(documents)').all().some(column => column.name === 'active_generation')) {
      db.exec('ALTER TABLE documents ADD COLUMN active_generation INTEGER NOT NULL DEFAULT 0');
    }
    const columns = new Set(db.prepare('PRAGMA table_info(snippets)').all().map(column => column.name));
    for (const [name, spec] of Object.entries({
      generation: 'INTEGER NOT NULL DEFAULT 0', section: 'INTEGER', section_path: 'TEXT',
      source_start: 'INTEGER', source_end: 'INTEGER', source_prefix: 'TEXT', source_suffix: 'TEXT',
      navigation: 'INTEGER NOT NULL DEFAULT 0',
    })) {
      if (!columns.has(name)) db.exec(`ALTER TABLE snippets ADD COLUMN ${name} ${spec}`);
    }
    db.exec('CREATE INDEX IF NOT EXISTS snippets_generation ON snippets(document, generation, section)');
  });
  const write = sql => readOnly ? undefined : db.prepare(sql);
  const getDocument = db.prepare('SELECT active_generation FROM documents WHERE id=?');
  const entry = write(`INSERT INTO snippets(document,title,page,text,generation,section,section_path,
    source_start,source_end,source_prefix,source_suffix,navigation)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  // Keep the expected size separately so deletion of only some chunks can be detected on restart.
  const metadata = db.prepare('SELECT value FROM metadata WHERE key=?');
  const saveSize = write('INSERT OR REPLACE INTO metadata(key,value) VALUES(?,?)');
  const insertKeywords = write('INSERT OR REPLACE INTO keywords(rowid,title,body) VALUES(?,?,?)');
  const readSections = db.prepare(`SELECT b.id,b.parent,b.title,b.path,b.page FROM book_sections b
    JOIN documents d ON d.id=b.document AND d.active_generation=b.generation WHERE d.id=? ORDER BY b.id`);
  const job = db.prepare('SELECT version,state FROM book_index_jobs WHERE document=?');
  const saveJob = write(`INSERT INTO book_index_jobs(document,version,state) VALUES(?,?,?)
    ON CONFLICT(document) DO UPDATE SET version=excluded.version,state=excluded.state`);

  let registering = Promise.resolve();
  let scheduled;
  let current;
  let closed = false;
  let retryTimer;
  let retryCount = 0;
  let refreshFailed = false;
  let dependency = 'pending';
  let digest = null;
  let records = new Map();
  const workers = new Set();
  const lifetime = new AbortController();
  const buildingNotes = new Map();

  // One statement observes one committed generation. Missing vectors reduce the
  // available search modes, but do not make an otherwise complete text index stale.
  function snapshot(ids) {
    const rows = db.prepare(`SELECT r.value AS id,d.active_generation AS generation,
      m.value AS expected,count(s.id) AS total,count(k.rowid) AS indexed,
      max(s.page IS NOT NULL) AS paged,j.state,j.version,
      EXISTS (SELECT 1 FROM book_sections b WHERE b.document=r.value
        AND b.generation=d.active_generation) AS structured
      FROM json_each(?) r
      LEFT JOIN documents d ON d.id=r.value
      LEFT JOIN metadata m ON m.key='coverage/' || d.id
      LEFT JOIN book_index_jobs j ON j.document=d.id
      LEFT JOIN snippets s ON s.document=d.id AND s.generation=d.active_generation
      LEFT JOIN keywords k ON k.rowid=s.id
      GROUP BY r.key ORDER BY r.key`).all(JSON.stringify(ids));
    return rows.map(({ id, generation, expected, total, indexed, paged, state, version, structured }) => ({
      id,
      generation: generation ?? -1,
      version: generation === null ? '' : `shelf-${bookIndexVersion}-${generation}`,
      complete: total > 0 && String(total) === expected && indexed === total &&
        ((!paged && !state) || (state === 'ready' && version === bookIndexVersion && structured === 1)),
    }));
  }

  function writeSnippets(item, generation, parts) {
    saveSize.run('coverage/' + item.id, String(parts.length));
    for (const part of parts) {
      const row = entry.run(item.id, item.title, part.page, part.text, generation, part.section ?? null,
        part.sectionPath || null, part.sourceStart ?? null, part.sourceEnd ?? null, part.sourcePrefix ?? null,
        part.sourceSuffix ?? null, part.navigation ?? 0).lastInsertRowid;
      const title = part.sectionPath ? item.title + ' ' + part.sectionPath : item.title;
      insertKeywords.run(row, terms(title).join(' '), terms(part.text).join(' '));
    }
  }

  /** 清掉已被替换或删除的索引行和对应的 FTS 条目。 */
  function removeGenerations(document, keep) {
    const where = keep === undefined ? 'document=?' : 'document=? AND generation<>?';
    const args = keep === undefined ? [document] : [document, keep];
    db.prepare(`DELETE FROM keywords WHERE rowid IN (SELECT id FROM snippets WHERE ${where})`).run(...args);
    db.prepare(`DELETE FROM snippets WHERE ${where}`).run(...args);
    db.prepare(`DELETE FROM book_sections WHERE ${where}`).run(...args);
  }

  const inspect = db.prepare(`SELECT s.id,s.vector,s.title,s.section_path,s.text,
    k.rowid IS NULL OR k.title IS NULL OR k.body IS NULL OR k.body='' AS missing
    FROM ${activeSnippets} LEFT JOIN keywords k ON k.rowid=s.id WHERE s.document=?`);
  const invalidate = write('UPDATE snippets SET vector=NULL WHERE id=?');
  const activate = write(`INSERT INTO documents(id,active_generation) VALUES(?,?)
    ON CONFLICT(id) DO UPDATE SET active_generation=excluded.active_generation`);
  const insertSection = write(`INSERT INTO book_sections
    (document,generation,id,parent,title,path,page,page_offset,origin) VALUES(?,?,?,?,?,?,?,?,?)`);

  /** 先检查活动代次。只补缺失的词项或损坏的向量，不重新读取健康资料的原文。 */
  function repair(record) {
    const { id } = record.item;
    const missing = [];
    const invalid = [];
    for (const row of inspect.iterate(id)) {
      record.total++;
      if (row.missing) missing.push(row);
      else record.keywords++;
      if (row.vector === null) continue;
      if (validVector(row.vector)) record.indexed++;
      else invalid.push(row.id);
    }
    if (!missing.length && !invalid.length) return;
    transaction(() => {
      for (const row of missing) {
        const title = [row.title, row.section_path].filter(Boolean).join(' ');
        insertKeywords.run(row.id, terms(title).join(' '), terms(row.text).join(' '));
      }
      for (const row of invalid) invalidate.run(row);
    });
    record.keywords += missing.length;
  }

  function prune(retained) {
    const stale = db.prepare('SELECT id FROM documents').all().filter(({ id }) => !retained.has(id));
    transaction(() => {
      for (const { id } of stale) {
        db.prepare('DELETE FROM documents WHERE id=?').run(id);
        db.prepare('DELETE FROM metadata WHERE key=?').run('coverage/' + id);
      }
      // 崩溃或外部恢复可能只留下旧切片或关键词。先清孤儿，防止 SQLite 重用其 rowid。
      for (const table of ['snippets', 'book_sections']) {
        db.exec(`DELETE FROM ${table} WHERE NOT EXISTS
          (SELECT 1 FROM documents d WHERE d.id=${table}.document AND d.active_generation=${table}.generation)`);
      }
      db.exec(`DELETE FROM keywords WHERE NOT EXISTS (SELECT 1 FROM snippets s WHERE s.id=keywords.rowid);
        DELETE FROM book_index_jobs WHERE document NOT IN (SELECT id FROM documents);
        DELETE FROM book_note_vectors WHERE document NOT IN (SELECT id FROM documents);`);
    });
  }

  async function registerDocuments(signal) {
    const { items } = await waitForLocalSearch(library.list(), signal);
    signal.throwIfAborted();
    const next = new Map(items.map(item => {
      const cancel = new AbortController();
      return [item.id, { item, cancel, signal: AbortSignal.any([signal, cancel.signal]),
        activity: 'pending', total: 0, keywords: 0, indexed: 0 }];
    }));
    prune(next);
    records = next;
    for (const record of next.values()) {
      signal.throwIfAborted();
      const { item, signal: local } = record;
      if (local.aborted) continue;
      record.activity = 'indexing';
      try {
        const document = getDocument.get(item.id);
        if (document) repair(record);
        const expected = metadata.get('coverage/' + item.id)?.value;
        const incomplete = expected !== undefined && Number(expected) !== record.total;
        if (record.total && expected === undefined) saveSize.run('coverage/' + item.id, String(record.total));
        if (!record.total || (incomplete && item.kind !== 'pdf')) {
          const { body } = await waitForLocalSearch(library.text(item.id), local);
          local.throwIfAborted();
          const parts = chunks(body, item.kind);
          if (!parts.length) {
            if (body.ocrUnavailable || record.total) record.reason = 'source';
            continue;
          }
          const generation = document ? document.active_generation + 1 : 0;
          transaction(() => {
            activate.run(item.id, generation);
            writeSnippets(item, generation, parts);
            removeGenerations(item.id, generation);
            if (item.kind === 'pdf') saveJob.run(item.id, bookIndexVersion, 'pending');
          });
          record.total = record.keywords = parts.length;
          record.indexed = 0;
        }
        if (item.kind === 'pdf') {
          const previous = job.get(item.id);
          record.needsBook = incomplete || previous?.version !== bookIndexVersion || previous.state !== 'ready' ||
            !readSections.get(item.id);
          record.book = record.needsBook ? 'pending' : 'ready';
        }
      } catch {
        if (!local.aborted) record.reason = 'source';
      } finally {
        record.activity = null;
      }
    }
  }

  /** 旧代次仍可检索。原件、结构和切片准备完毕后才在同一事务内切换。 */
  async function buildBook(record) {
    const { item, signal } = record;
    const previous = getDocument.get(item.id)?.active_generation;
    if (previous === undefined || signal.aborted) return;
    record.activity = 'indexing';
    record.book = 'building';
    try {
      saveJob.run(item.id, bookIndexVersion, 'building');
      const { body } = await waitForLocalSearch(library.text(item.id), signal);
      signal.throwIfAborted();
      if (body.ocrUnavailable) throw new Error('扫描文字尚未就绪。');
      const bytes = await waitForLocalSearch(library.original(item.id), signal);
      signal.throwIfAborted();
      const outline = await waitForLocalSearch(readBookOutline(bytes, body.pages.length, signal), signal);
      const { snippets, sections } = buildBookStructure(body.pages, outline);
      if (!snippets.length) throw new Error('缺少可读原文。');
      const { items } = await waitForLocalSearch(library.list(), signal);
      signal.throwIfAborted();
      if (!items.some(candidate => candidate.id === item.id) ||
          getDocument.get(item.id)?.active_generation !== previous) return;
      const generation = previous + 1;
      transaction(() => {
        activate.run(item.id, generation);
        for (const section of sections) {
          insertSection.run(item.id, generation, section.id, section.parent, section.title, section.path,
            section.page, section.offset, section.origin);
        }
        writeSnippets(item, generation, snippets);
        removeGenerations(item.id, generation);
        saveJob.run(item.id, bookIndexVersion, 'ready');
      });
      record.total = record.keywords = snippets.length;
      record.indexed = 0;
      record.book = 'ready';
    } catch {
      if (!signal.aborted) {
        record.reason = 'structure';
        record.book = 'failed';
        saveJob.run(item.id, bookIndexVersion, 'failed');
      }
    } finally {
      record.activity = null;
      record.needsBook = false;
    }
  }

  function cancelBook(document) {
    records.get(document)?.cancel.abort();
  }

  const pendingRows = db.prepare(`SELECT s.id,s.generation,s.title,s.section_path,s.text
    FROM ${activeSnippets} WHERE s.document=? AND s.vector IS NULL ORDER BY s.id LIMIT ?`);
  const save = write(`UPDATE snippets SET vector=?
    WHERE id=? AND document=? AND generation=? AND text=? AND vector IS NULL
      AND EXISTS (SELECT 1 FROM documents d WHERE d.id=snippets.document AND d.active_generation=snippets.generation)`);

  async function fillVectors(record) {
    const { item, signal } = record;
    if (signal.aborted || !record.total || record.indexed === record.total) return;
    record.activity = 'indexing';
    if (record.reason === 'embedding') record.reason = undefined;
    try {
      while (record.indexed < record.total) {
        const batch = pendingRows.all(item.id, batchSize);
        if (!batch.length) break;
        const input = batch.map(row => [row.title, row.section_path, row.text].filter(Boolean).join('\n'));
        const vectors = await waitForLocalSearch(embed(input, signal, 45_000), signal);
        signal.throwIfAborted();
        let written = 0;
        transaction(() => {
          batch.forEach((row, index) => {
            written += save.run(vectors[index], row.id, item.id, row.generation, row.text).changes;
          });
        });
        record.indexed += written;
        if (written !== batch.length) break;
      }
    } catch {
      if (!signal.aborted) record.reason ??= 'embedding';
    } finally {
      record.activity = null;
    }
  }

  /** 未就绪的原文与 PDF 最多重试三轮。长期离线只检查本机模型，不反复扫描原文。 */
  function scheduleRetry(signal, reconcile = false) {
    if (signal.aborted || retryTimer) return;
    const delay = Math.min(300_000, 15_000 * 2 ** Math.min(5, retryCount++));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (signal.aborted) return;
      if (!reconcile) startWorker(signal, []);
      else void reconcileShelf(true).catch(() => {
        if (!closed) console.warn('书架索引自动恢复失败，可在书架重试。');
      });
    }, delay);
    retryTimer.unref?.();
  }

  async function rebuild(signal, books) {
    const all = [...records.values()];
    const waiting = new Set(books);
    const structures = (async () => {
      for (const record of books) {
        signal.throwIfAborted();
        if (!record.signal.aborted) await buildBook(record);
      }
    })();
    const vectors = (async () => {
      if (!all.some(record => record.total)) return;
      const result = await waitForLocalSearch(embeddingDependency(signal), signal);
      signal.throwIfAborted();
      dependency = result.state;
      digest = result.digest ?? null;
      if (!digest) return;
      if (digest !== metadata.get('model')?.value) {
        transaction(() => {
          db.exec('UPDATE snippets SET vector=NULL WHERE vector IS NOT NULL; DELETE FROM book_note_vectors;');
          db.prepare("INSERT OR REPLACE INTO metadata VALUES('model', ?)").run(digest);
        });
        for (const record of all) record.indexed = 0;
      }
      for (const record of all) {
        signal.throwIfAborted();
        if (!waiting.has(record)) await fillVectors(record);
      }
      await structures;
      for (const record of books) {
        signal.throwIfAborted();
        await fillVectors(record);
      }
    })();
    const results = await Promise.allSettled([structures, vectors]);
    if (signal.aborted) return;
    if (results.some(result => result.status === 'rejected')) {
      dependency = 'offline';
      digest = null;
    }
    if (retryCount < 3 && all.some(record => !record.signal.aborted &&
        (record.reason === 'source' || record.reason === 'structure'))) scheduleRetry(signal, true);
    else if (all.some(record => !record.signal.aborted && record.total &&
        (!digest || record.indexed < record.total))) scheduleRetry(signal);
    else retryCount = 0;
  }

  function startWorker(signal, books) {
    const running = rebuild(signal, books);
    workers.add(running);
    void running.then(() => workers.delete(running), () => {
      workers.delete(running);
      if (!signal.aborted) {
        refreshFailed = true;
        if (retryCount < 3) scheduleRetry(signal, true);
      }
    });
  }

  /** 同一轮调用合并。清单变化会取消前一轮的慢读和推理，防止删除后回写。 */
  function refresh() {
    return reconcileShelf(false);
  }

  function reconcileShelf(retry) {
    if (closed) return Promise.resolve();
    if (!retry) retryCount = 0;
    if (scheduled) return scheduled;
    clearTimeout(retryTimer);
    retryTimer = null;
    current?.abort();
    current = new AbortController();
    const { signal } = current;
    scheduled = registering.then(async () => {
      scheduled = null;
      if (signal.aborted) return;
      try {
        await registerDocuments(signal);
        if (signal.aborted) return;
        refreshFailed = false;
        startWorker(signal, [...records.values()].filter(record => record.needsBook));
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    });
    // A rejected registration is returned to its caller. Keep the queue usable for the next retry.
    registering = scheduled.catch(() => {
      if (signal.aborted) return;
      refreshFailed = true;
      if (retryCount < 3) scheduleRetry(signal, true);
    });
    return scheduled;
  }

  async function whenIdle() {
    while (true) {
      const task = registering;
      await task;
      await Promise.allSettled([...workers]);
      if (task === registering && !workers.size) return;
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    current?.abort();
    clearTimeout(retryTimer);
    digest = null;
    db.close();
  }

  const selectSource = `SELECT s.generation,s.document,s.title,s.page,s.text,s.section,s.section_path AS sectionPath,
    s.source_start AS sourceStart,s.source_end AS sourceEnd,s.source_prefix AS sourcePrefix,s.source_suffix AS sourceSuffix
    FROM ${activeSnippets} WHERE s.id=?`;
  const read = db.prepare(selectSource);
  const readDocument = db.prepare(selectSource + ' AND s.document=?');
  const nextPage = db.prepare(`SELECT s.id FROM ${activeSnippets}
    WHERE s.document=? AND s.page=? AND s.section=? AND s.navigation=0 ORDER BY s.source_start LIMIT 1`);
  const chapterSpans = db.prepare(`SELECT s.id,s.section FROM ${activeSnippets}
    WHERE s.document=? AND s.source_start IS NOT NULL AND s.navigation=0 ORDER BY s.page,s.source_start`);
  const findAnchor = db.prepare(`SELECT s.id FROM ${activeSnippets}
    WHERE s.document=? AND s.page=? AND s.source_start=? AND s.source_end=? AND s.text=?`);

  function readSource(id, documentId) {
    const row = documentId === undefined ? read.get(id) : readDocument.get(id, documentId);
    if (!row) return null;
    const { document, title, page, text, sectionPath, sourceStart, sourceEnd, sourcePrefix, sourceSuffix } = row;
    const anchor = sourceStart === null ? {} : { sectionPath, sourceStart, sourceEnd, sourcePrefix, sourceSuffix };
    return { id, generation: row.generation, section: row.section, source: { kind: 'library', document, title, page, text, ...anchor } };
  }

  function followingPage(document, first, paired) {
    if (!first || paired || first.section === null) return null;
    const { page, text, sourceSuffix } = first.source;
    if (sourceSuffix?.trim() || !/[\p{L}\p{N},，]$/u.test(text)) return null;
    const next = nextPage.get(document, page + 1, first.section);
    return next ? readSource(next.id, document) : null;
  }

  function preferredSecond(document, { query, candidates, paired }) {
    const first = candidates[0];
    if (!first || paired) return null;
    if (/为什么|为何|为何会|原理|原因|\bwhy\b/iu.test(query)) {
      const branch = source => source.sectionPath?.split(' / ').slice(0, 2).join(' / ');
      const different = candidates.slice(1, 4).find(candidate =>
        branch(candidate.source) && branch(candidate.source) !== branch(first.source));
      if (different) return different;
    }
    return followingPage(document, first, paired);
  }

  async function noteVectors(document, entries) {
    const modelDigest = digest;
    if (!modelDigest || !entries.length) return null;
    const signature = createHash('sha256').update(JSON.stringify([modelDigest, entries.map(entry => entry.text)])).digest('hex');
    const cached = db.prepare('SELECT signature,vectors FROM book_note_vectors WHERE document=?').get(document);
    if (cached?.signature === signature && cached.vectors.byteLength === entries.length * 4096) {
      return new Float32Array(cached.vectors.buffer, cached.vectors.byteOffset, entries.length * 1024);
    }
    if (readOnly) return null;
    if (buildingNotes.has(signature + document)) return buildingNotes.get(signature + document);
    const pending = (async () => {
      const vectors = new Float32Array(entries.length * 1024);
      const deadline = AbortSignal.any([lifetime.signal, AbortSignal.timeout(16_000)]);
      for (let start = 0; start < entries.length; start += batchSize) {
        const batch = await embed(entries.slice(start, start + batchSize).map(entry => entry.text), deadline);
        batch.forEach((vector, offset) => vectors.set(vector, (start + offset) * 1024));
      }
      if (!lifetime.signal.aborted && digest === modelDigest && getDocument.get(document)) {
        db.prepare(`INSERT INTO book_note_vectors VALUES(?,?,?) ON CONFLICT(document)
          DO UPDATE SET signature=excluded.signature,vectors=excluded.vectors`)
          .run(document, signature, vectors);
      }
      return vectors;
    })().catch(() => null).finally(() => buildingNotes.delete(signature + document));
    buildingNotes.set(signature + document, pending);
    return pending;
  }

  function supplementalSources(document, group, sections, entries, vectors, queryVector, queryIndex) {
    const hits = rankNotes(group.query, entries, vectors, queryVector);
    const chapters = new Set(entries.map(entry => entry.chapter));
    const parents = new Map(sections.map(section => [section.id, section.parent]));
    function chapterOf(candidate) {
      for (let id = candidate?.section; id != null; id = parents.get(id)) if (chapters.has(id)) return id;
      return null;
    }
    const first = chapterOf(group.candidates[0]);
    const second = chapterOf(preferredSecond(document, group) || group.candidates[1]);
    let hint = hits[0];
    if (!group.hinted && first && second && hint) {
      // 两段原文已来自同一章时，摘要只在对应章内补证。
      if (first === second) {
        hint = hits.find(entry => entry.chapter === first && entry.score >= hint.score - 0.10);
      } else if (hint.chapter === first) {
        // 摘要若只重复首条原文的范围，保留第二章候选，避免改述题丢失另一处证据。
        hint = hits.find(entry => entry.chapter === second && entry.score >= hint.score - 0.10);
      }
    }
    if (!hint) return [];
    const scope = 's.document=? AND s.navigation=0';
    const anchored = hint.sources.flatMap(source => {
      const hit = findAnchor.get(document, source.page, source.sourceStart, source.sourceEnd, source.text);
      const resolved = hit && readSource(hit.id, document);
      return resolved ? [resolved] : [];
    });
    const descendants = new Set(anchored.length ? anchored.map(hit => hit.section) : [hint.chapter]);
    for (const section of sections) if (descendants.has(section.parent)) descendants.add(section.id);
    const ids = [...descendants].filter(id => Number.isInteger(id));
    if (!ids.length) return anchored;
    const extended = group.query + ' ' + (hint.labels.join(' ') || hint.text.slice(0, 100));
    const regional = rankedSnippets(extended, scope + ` AND s.section IN (${ids.map(() => '?').join(',')})`,
      [document, ...ids], queryVector, { queryIndex, phase: 'supplement' });
    const anchoredIds = new Set(anchored.map(hit => hit.id));
    return [...new Map([
      ...regional.filter(hit => anchoredIds.has(hit.id)), ...anchored, ...regional,
    ].map(hit => [hit.id, hit])).values()].map(hit => ({ ...hit, suggestedChapter: hint.chapter }));
  }

  /** 每个正文片段只属于一个提炼单元。正文/附录可能位于卷级书签下面。 */
  function bookChapters(document) {
    const sections = readSections.all(document);
    const roots = new Set(sections.filter(section => section.parent === null && !ancillary.test(section.title))
      .map(section => section.id));
    const owners = new Map();
    const units = new Map();
    const byId = new Map(sections.map(section => [section.id, section]));
    const explicit = new Set(sections.filter(section => chapterTitle.test(section.title.normalize('NFKC')))
      .map(section => section.id));
    // 同一卷已经有明确章节点时，以章节点作为生成入口。
    for (const id of explicit) {
      for (let parent = byId.get(id)?.parent; parent != null; parent = byId.get(parent)?.parent) roots.delete(parent);
    }
    for (const section of sections) {
      const owner = owners.get(section.parent);
      if (owner) owners.set(section.id, owner);
      else if (explicit.has(section.id) || roots.has(section.id)) {
        const unit = { id: section.id, title: section.title, path: section.path, page: section.page, spans: [] };
        units.set(section.id, unit);
        owners.set(section.id, unit);
      }
    }
    for (const row of chapterSpans.all(document)) {
      const unit = owners.get(row.section);
      const hit = unit && readSource(row.id);
      if (hit) unit.spans.push(hit.source);
    }
    return [...units.values()].filter(unit => unit.spans.length).map(unit => ({
      ...unit, lastPage: unit.spans.at(-1).page,
    }));
  }

  /** 在向量请求结束后同步读取候选，避免检索中途切换到另一个索引代次。 */
  function rankedSnippets(query, scope, args, vector, context) {
    function lexical() {
      const words = [...new Set(terms(query))].slice(0, 60);
      if (!words.length) return [];
      const expression = words.map(word => `"${word}"`).join(' OR ');
      return db.prepare(`SELECT s.id,bm25(keywords, 3, 1) AS score FROM ${activeSnippets}
        JOIN keywords ON s.id=keywords.rowid WHERE keywords MATCH ? AND ${scope}
        ORDER BY score,s.id LIMIT 30`).all(expression, ...args);
    }
    function* dense() {
      const rows = db.prepare(`SELECT s.id,s.vector FROM ${activeSnippets}
        WHERE s.vector IS NOT NULL AND ${scope} ORDER BY s.id`).iterate(...args);
      for (const row of rows) {
        const available = validVector(row.vector);
        if (available) yield { id: row.id, score: cosine(available, vector) };
      }
    }
    // The desktop can commit a new generation between SQL statements even
    // during synchronous JS. Resolve ranked rowids in the very same snapshot.
    function rank() {
      if (readOnly && vector && metadata.get('model')?.value !== digest) {
        throw new Error('检索期间向量索引已切换。');
      }
      return shelfRanks(context, context.mode === 'semantic' ? undefined : lexical, vector ? dense : undefined)
        .map(({ id }) => readSource(id)).filter(Boolean);
    }
    return readOnly ? transaction(rank) : rank();
  }

  function hasVectors(scope, args) {
    const rows = db.prepare(`SELECT s.vector FROM ${activeSnippets}
      WHERE s.vector IS NOT NULL AND ${scope}`).iterate(...args);
    for (const { vector } of rows) if (validVector(vector)) return true;
    return false;
  }

  async function matchingModel(signal) {
    const local = await waitForLocalSearch(embeddingDependency(signal), signal);
    signal.throwIfAborted();
    return local.digest && local.digest === metadata.get('model')?.value ? local.digest : null;
  }

  async function vectorState(ids, signal) {
    signal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    signal.throwIfAborted();
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === 'string' && id)) return false;
    const permitted = [JSON.stringify(ids)];
    const scope = 's.document IN (SELECT value FROM json_each(?))';
    if (!hasVectors(scope, permitted)) return false;
    return Boolean(await matchingModel(signal)) && hasVectors(scope, permitted);
  }

  async function embedQueries(queries, scope, args, signal, semantic = true, timeoutMs) {
    const populated = semantic && (readOnly || digest) && hasVectors(scope, args);
    if (readOnly && populated) digest = await matchingModel(signal);
    const fingerprint = digest;
    const availability = !semantic ? 'disabled' : !fingerprint ? 'offline' : populated ? 'ready' : 'empty';
    return queryVectors(queries, availability, async (input, budget) => {
      // The host supplies a short-lived per-device, per-grant cache. Never
      // retain the raw question, reuse a different model, or cache failures.
      const cache = readOnly && input.length === 1 ? options.vectorCache : undefined;
      const key = cache && createHash('sha256').update(JSON.stringify([fingerprint, input[0]])).digest('hex');
      if (cache?.has(key)) return [cache.get(key)];
      const unique = [...new Set(input)];
      const vectors = await waitForLocalSearch(embed(unique, budget), budget);
      budget.throwIfAborted();
      if (fingerprint !== digest || (readOnly && metadata.get('model')?.value !== fingerprint))
        throw new Error('检索期间向量模型已切换。');
      if (cache) {
        cache.set(key, vectors[0]);
        while (cache.size > 16) cache.delete(cache.keys().next().value);
      }
      return input.map(query => vectors[unique.indexOf(query)]);
    }, signal, timeoutMs, options.onStage);
  }

  // 等待本机模型期间可能删除资料、切换活动代次或复用 SQLite 行号。
  function stillActive(hit) {
    const row = read.get(hit.id);
    return row && row.generation === hit.generation && row.document === hit.source.document &&
      row.text === hit.source.text && row.page === hit.source.page && row.sourceStart === (hit.source.sourceStart ?? null);
  }

  /** 按资料范围检索，书架跨文档查询保留同源片段上限。 */
  async function search(query, {
    only, exclude, allowedDocuments, limit = 5, perDocumentLimit, distinctPages = false, signal, semantic = true,
    mode = semantic ? 'deep' : 'keyword',
  } = {}) {
    signal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    signal.throwIfAborted();
    const filters = [];
    const args = [];
    if (readOnly && !only && !allowedDocuments) return [];
    // 允许范围在任何异步工作前固定下来，向量可用性、两路召回和精排共用同一交集。
    if (allowedDocuments !== undefined) {
      if (!Array.isArray(allowedDocuments) || !allowedDocuments.length ||
          !allowedDocuments.every(id => typeof id === 'string' && id.length > 0)) return [];
      filters.push('s.document IN (SELECT value FROM json_each(?))');
      args.push(JSON.stringify([...new Set(allowedDocuments)]));
    }
    if (only !== undefined) {
      filters.push('s.document=?');
      args.push(only);
    }
    if (exclude !== undefined) {
      filters.push('s.document<>?');
      args.push(exclude);
    }
    const scope = filters.join(' AND ') || '1';
    if (perDocumentLimit !== undefined && (!Number.isSafeInteger(perDocumentLimit) || perDocumentLimit < 1)) {
      return [];
    }
    const cap = perDocumentLimit ?? (only ? Infinity : 2);
    await registering;
    signal.throwIfAborted();
    // A shelf-wide lookup may be the first request after the local model has been unloaded.
    const [vector] = await embedQueries([query], scope, args, signal, mode !== 'keyword', allowedDocuments ? 12_000 : undefined);
    signal?.throwIfAborted();
    const context = { queryIndex: 0, phase: 'initial', mode };
    const fused = rankedSnippets(query, scope, args, vector, context);
    const timeoutMs = options.rerankTimeoutMs ?? (allowedDocuments ? 40_000 : undefined);
    const rerank = shelfReranker(mode === 'deep' ? options.reranker : undefined, timeoutMs, options.onStage);
    const candidates = await rerank(query, fused, context, signal);
    signal?.throwIfAborted();
    return chooseEvidence(context, candidates, reject => {
      const results = [];
      const perDoc = new Map();
      const pages = new Map();
      const texts = new Set();
      for (const hit of candidates) {
        if (!stillActive(hit)) { reject(hit.id, 'stale'); continue; }
        const { document, page, text } = hit.source;
        const count = perDoc.get(document) || 0;
        const textKey = distinctPages ? text.normalize('NFKC').replace(/\s+/gu, ' ').trim() : null;
        if (distinctPages && (texts.has(textKey) || (page != null && pages.get(document)?.has(page)))) {
          reject(hit.id, 'duplicate');
          continue;
        }
        if (count >= cap) { reject(hit.id, 'document_cap'); continue; }
        if (results.length >= limit) continue;
        if (distinctPages) {
          texts.add(textKey);
          if (page != null) {
            if (!pages.has(document)) pages.set(document, new Set());
            pages.get(document).add(page);
          }
        }
        perDoc.set(document, count + 1);
        results.push(hit);
      }
      return results;
    }).map(hit => hit.source);
  }

  /** 每条子查询先取一项证据，再补一项不同位置的证据。 */
  async function searchBook(document, queries, signal, { notes = [], mode = 'deep' } = {}) {
    signal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    await registering;
    signal.throwIfAborted();
    const vectors = await embedQueries(queries.map(item => item.query), 's.document=?', [document], signal, mode !== 'keyword');
    signal?.throwIfAborted();
    const generation = getDocument.get(document)?.active_generation;
    const sections = readSections.all(document);
    const groups = queries.map(({ query, sectionHint }, index) => {
      const context = { queryIndex: index, phase: 'initial', mode };
      const hit = matchBookSection(sections, sectionHint);
      const navigation = /目录|目次|版权|出版(?:年|时|日|社)|(?:首次|最初)出版|\bisbn\b|table of contents|copyright|publication date|publisher/iu.test(query);
      const scope = navigation ? 's.document=?' : 's.document=? AND s.navigation=0';
      if (hit) {
        const descendants = new Set([hit.id]);
        for (const section of sections) if (descendants.has(section.parent)) descendants.add(section.id);
        const ids = [...descendants];
        const local = rankedSnippets(query, scope + ` AND s.section IN (${ids.map(() => '?').join(',')})`,
          [document, ...ids], vectors[index], context);
        if (local.length) {
          const words = new Set(terms(query));
          const mentioned = new Map();
          for (const section of sections) {
            if (section.id === hit.id || !descendants.has(section.id)) continue;
            const labels = terms(section.title).filter(word => word.length > 1 && !/^\d+$/u.test(word));
            if (labels.length >= 2 && labels.every(word => words.has(word))) mentioned.set(section.id, labels);
          }
          const named = local.find(candidate => mentioned.has(candidate.section));
          const other = named && local.find(candidate => candidate.section !== named.section && mentioned.has(candidate.section));
          if (other) {
            // 复合子问题提到多个下级小节时，优先给出两个不同小节的证据。
            // 同一小节优先提供包含所问术语的正文，避免只带回图中的符号。
            const leads = [named, other].map(fallback => local.find(candidate => {
              if (candidate.section !== fallback.section) return false;
              const body = candidate.source.text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
              return mentioned.get(candidate.section).every(word => body.includes(word));
            }) || fallback);
            const candidates = [...leads, ...local.filter(candidate => leads.every(lead => candidate.id !== lead.id))];
            const confident = navigation || leads.every(lead => {
              const body = lead.source.text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
              return mentioned.get(lead.section).every(word => body.includes(word));
            });
            return { query, candidates, pinned: 2, paired: true, confident, navigation, hinted: true };
          }
          // 定义题优先给出小节开头的原始定义，并保留后续例子用于补证。
          const opening = /定义|概念|是什么|definition|what is/iu.test(query) &&
            local.find(candidate => candidate.section === hit.id && candidate.source.page === hit.page);
          const reasoning = /推导|证明|求导|derivation|proof/iu.test(query) &&
            local.slice(0, 8).find(candidate => /推导|导数|整理|可得|因此|得到/iu.test(candidate.source.text.replace(/\s+/gu, '')));
          const lead = opening || reasoning;
          const candidates = lead ? [lead, ...local.filter(candidate => candidate.id !== lead.id)] : local;
          return { query, candidates, pinned: lead ? 1 : 0, confident: navigation || rawConfident(query, candidates), navigation, hinted: true };
        }
      }
      const candidates = rankedSnippets(query, scope, [document], vectors[index], context);
      return { query, candidates, confident: navigation || rawConfident(query, candidates), navigation };
    });
    const rerank = shelfReranker(mode === 'deep' ? options.reranker : undefined, options.rerankTimeoutMs, options.onStage);
    for (const [queryIndex, group] of groups.entries()) {
      const context = { queryIndex, phase: 'initial' };
      const before = group.candidates;
      group.candidates = await rerank(group.query, before, context, signal, group.pinned);
      signal?.throwIfAborted();
      if (!group.paired && !group.navigation && before !== group.candidates) {
        group.confident = rawConfident(group.query, group.candidates);
      }
    }
    if (getDocument.get(document)?.active_generation !== generation ||
        (readOnly && groups.some(group => group.candidates.some(hit => !stillActive(hit))))) {
      return groups.map(({ query, candidates }, queryIndex) => ({
        query, confident: false,
        sources: chooseEvidence({ queryIndex, phase: 'initial' }, candidates, reject => {
          for (const hit of candidates) reject(hit.id, 'stale');
          return [];
        }),
      }));
    }
    const weakGroups = groups.filter(group => !group.navigation && !group.confident);
    if (weakGroups.length && (mode === 'deep' || mode === 'hybrid')) {
      const available = readOnly
        ? cachedHints(options.chapterPath, document, () => transaction(() => bookChapters(document)))
        : typeof notes === 'function' ? await waitForLocalSearch(notes(), signal) : notes;
      signal.throwIfAborted();
      const entries = noteEntries(available);
      const noteEmbeddings = vectors.length ? await waitForLocalSearch(noteVectors(document, entries), signal) : null;
      signal?.throwIfAborted();
      if (getDocument.get(document)?.active_generation !== generation) {
        if (readOnly) return groups.map(({ query }) => ({ query, confident: false, sources: [] }));
        return searchBook(document, queries, signal, { mode });
      }
      for (const [index, group] of groups.entries()) {
        if (group.navigation || group.confident || !entries.length) continue;
        const extra = supplementalSources(document, group, sections, entries, noteEmbeddings, vectors[index], index);
        if (extra.length) group.extra = extra;
        if (!group.candidates.length) group.candidates = extra;
      }
    }
    // 各组先保留首条，再挑选不会挤掉其他问题首条的补证。
    const used = new Set(groups.flatMap(g => g.candidates.length ? [g.candidates[0].id] : []));
    return groups.map((group, queryIndex) => {
      const { query, candidates, extra = [], confident } = group;
      const first = candidates[0];
      const preferred = preferredSecond(document, group);
      const all = [...new Map([...candidates, ...extra, ...(preferred ? [preferred] : [])]
        .map(hit => [hit.id, hit])).values()];
      const selected = chooseEvidence({ queryIndex, phase: 'initial' }, all, reject => {
        if (!first) return [];
        for (const hit of all) if (used.has(hit.id)) reject(hit.id, 'duplicate');
        const next = extra.find(candidate => !used.has(candidate.id)) ??
          (preferred && !used.has(preferred.id) ? preferred : candidates.find(candidate => !used.has(candidate.id)));
        if (next) used.add(next.id);
        return next ? [first, next] : [first];
      });
      const suggestedChapter = selected.at(-1)?.suggestedChapter ?? first?.suggestedChapter;
      return { query, confident, sources: selected.map(hit => hit.source),
        ...(suggestedChapter && { suggestedChapter }) };
    });
  }

  function bookHeadings(document, question) {
    const words = new Set(terms(question));
    return readSections.all(document).map(section => {
      const direct = [...new Set(terms(section.title))].filter(word => words.has(word))
        .reduce((sum, word) => sum + (/^[a-z]{3,}$/u.test(word) ? Math.min(14, word.length * 2) : word.length), 0);
      const context = [...new Set(terms(section.path.slice(0, -section.title.length)))]
        .filter(word => /^[a-z]{3,}$/u.test(word) && words.has(word)).length;
      return { title: section.path, score: direct + (direct >= 4 ? context * 5 : 0) };
    }).filter(section => section.score >= 4).sort((a, b) => b.score - a.score).slice(0, 12)
      .map(section => section.title);
  }

  /** 返回索引覆盖量，包含书架已列出、但尚未成功写入 SQLite 的资料。 */
  function status() {
    let total = 0;
    let indexed = 0;
    const books = {};
    const documents = Object.fromEntries([...records].map(([id, record]) => {
      total += record.total;
      indexed += record.indexed;
      if (record.book) books[record.book] = (books[record.book] || 0) + 1;
      return [id, documentProgress(record, dependency)];
    }));
    return { total, indexed, mode: digest ? 'hybrid' : 'lexical', books, documents, refreshFailed };
  }

  async function checkDependency() {
    const result = closed ? { state: 'offline' } : await embeddingDependency(lifetime.signal);
    if (!closed && result.state === 'ready' && result.digest !== digest) {
      void refresh().catch(() => console.warn('本机向量服务已恢复，书架索引待重试。'));
    }
    return { state: result.state, model, ...status() };
  }

  if (readOnly) return { close, snapshot, search, searchBook, vectorState };
  return { refresh, whenIdle, close, search, searchBook, bookChapters, bookHeadings, cancelBook, status, checkDependency, snapshot };
}

function noteEntries(notes = []) {
  return notes.flatMap(note => [
    ...note.points.map(point => ({ ...point, labels: [point.title, ...point.aliases] })),
    ...note.summary.map(bullet => ({ ...bullet, labels: [] })),
  ].map(entry => ({
    chapter: note.chapter, labels: entry.labels, sources: entry.sources || [],
    text: [...entry.labels, entry.text].join(' '),
  })));
}

function rankNotes(query, entries, vectors, queryVector) {
  const clean = text => normalizeSearch(text).replace(/[^\p{L}\p{N}]/gu, '');
  const plain = clean(query);
  const words = queryTerms(query);
  function exactLabel(label) {
    const normalized = clean(label);
    if (/^[a-z0-9]+$/u.test(normalized)) return words.has(normalized);
    return normalized.length >= 3 && plain.includes(normalized);
  }
  const hits = [];
  for (const [index, entry] of entries.entries()) {
    const exact = entry.labels.some(exactLabel);
    const labelOverlap = wordCoverage(words, entry.labels.join(' '));
    const overlap = wordCoverage(words, entry.text);
    const score = vectors && queryVector
      ? similarity(queryVector, vectors.subarray(index * 1024, (index + 1) * 1024)) : 0;
    if (exact || (labelOverlap >= 2 && overlap >= 3) ||
      overlap >= Math.max(5, Math.ceil(words.size / 3)) || score >= 0.44) {
      hits.push({ ...entry, score: score + (exact ? 0.20 : 0) + Math.min(overlap, 8) * 0.015 });
    }
  }
  return hits.sort((a, b) => b.score - a.score);
}
