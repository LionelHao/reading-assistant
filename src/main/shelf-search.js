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
      work();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  transaction(() => {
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
  const getDocument = db.prepare('SELECT active_generation FROM documents WHERE id=?');
  const entry = db.prepare(`INSERT INTO snippets(document,title,page,text,generation,section,section_path,
    source_start,source_end,source_prefix,source_suffix,navigation)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertKeywords = db.prepare('INSERT INTO keywords(rowid,title,body) VALUES(?,?,?)');
  const readSections = db.prepare(`SELECT b.id,b.parent,b.title,b.path,b.page FROM book_sections b
    JOIN documents d ON d.id=b.document AND d.active_generation=b.generation WHERE d.id=? ORDER BY b.id`);
  const job = db.prepare('SELECT version,state FROM book_index_jobs WHERE document=?');
  const saveJob = db.prepare(`INSERT INTO book_index_jobs(document,version,state) VALUES(?,?,?)
    ON CONFLICT(document) DO UPDATE SET version=excluded.version,state=excluded.state`);

  let registering = Promise.resolve();
  let embedding;
  let bookBuilding;
  let activeBook;
  let booksDirty = false;
  let dirty = false;
  let digest = null;
  const buildingNotes = new Map();

  function writeSnippets(item, generation, parts) {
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

  /** 给新资料建立关键词索引，复用已有版本的正文片段。 */
  async function registerDocuments() {
    const { items } = await library.list();
    const retained = new Set(items.map(item => item.id));
    const stale = db.prepare('SELECT id FROM documents').all().filter(({ id }) => !retained.has(id));
    if (stale.length) {
      const removeDocument = db.prepare('DELETE FROM documents WHERE id=?');
      const removeJob = db.prepare('DELETE FROM book_index_jobs WHERE document=?');
      transaction(() => {
        for (const { id } of stale) {
          removeGenerations(id);
          removeJob.run(id);
          db.prepare('DELETE FROM book_note_vectors WHERE document=?').run(id);
          removeDocument.run(id);
        }
      });
    }
    const doc = db.prepare('INSERT INTO documents(id) VALUES(?)');
    for (const item of items) {
      if (getDocument.get(item.id)) continue;
      const contents = await library.text(item.id).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!contents) continue;
      const { body } = contents;
      const parts = chunks(body);
      transaction(() => {
        writeSnippets(item, 0, parts);
        doc.run(item.id);
      });
    }
  }

  /** 保留正在使用的原文索引，直到一次事务完成新代次切换与旧代次清理。 */
  async function buildBooks() {
    const { items } = await library.list();
    const insertSection = db.prepare(`INSERT INTO book_sections
      (document,generation,id,parent,title,path,page,page_offset,origin) VALUES(?,?,?,?,?,?,?,?,?)`);
    for (const item of items) {
      if (item.kind !== 'pdf' || !getDocument.get(item.id)) continue;
      const previous = job.get(item.id);
      if (previous?.version === bookIndexVersion && previous.state === 'ready') continue;
      saveJob.run(item.id, bookIndexVersion, 'building');
      const controller = new AbortController();
      activeBook = { document: item.id, controller };
      try {
        const { body } = await library.text(item.id);
        if (body.ocrUnavailable) throw new Error('扫描文字尚未就绪。');
        const outline = await readBookOutline(await library.original(item.id), body.pages.length, controller.signal);
        const { snippets, sections } = buildBookStructure(body.pages, outline);
        const current = getDocument.get(item.id);
        if (!current || !(await library.list()).items.some(candidate => candidate.id === item.id)) continue;
        controller.signal.throwIfAborted();
        const generation = current.active_generation + 1;
        transaction(() => {
          if (!db.prepare('UPDATE documents SET active_generation=? WHERE id=? AND active_generation=?')
            .run(generation, item.id, current.active_generation).changes) return;
          for (const section of sections) {
            insertSection.run(item.id, generation, section.id, section.parent, section.title, section.path,
              section.page, section.offset, section.origin);
          }
          writeSnippets(item, generation, snippets);
          removeGenerations(item.id, generation);
          saveJob.run(item.id, bookIndexVersion, 'ready');
        });
        scheduleVectors();
      } catch {
        if (!controller.signal.aborted && getDocument.get(item.id)) saveJob.run(item.id, bookIndexVersion, 'failed');
      } finally {
        activeBook = null;
      }
    }
  }

  function cancelBook(document) {
    if (activeBook?.document === document) activeBook.controller.abort();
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
    const pending = db.prepare(`SELECT s.id,s.document,s.generation,s.title,s.section_path,s.text
      FROM ${activeSnippets} WHERE s.vector IS NULL ORDER BY s.id DESC LIMIT ?`);
    const save = db.prepare('UPDATE snippets SET vector=? WHERE id=? AND document=? AND generation=? AND text=?');
    for (let batch = pending.all(batchSize); batch.length; batch = pending.all(batchSize)) {
      const vectors = await embed(batch.map(row => [row.title, row.section_path, row.text].filter(Boolean).join('\n')));
      for (const [index, row] of batch.entries()) save.run(vectors[index], row.id, row.document, row.generation, row.text);
    }
  }

  function scheduleVectors() {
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
  }

  /** 关键词索引先就绪。PDF 结构发现和向量补建各自合并后台更新。 */
  function refresh() {
    const registered = registering.then(registerDocuments);
    registering = registered.catch(() => {});
    booksDirty = true;
    if (!bookBuilding) {
      bookBuilding = (async () => {
        while (booksDirty) {
          booksDirty = false;
          await registering;
          await buildBooks();
        }
      })().catch(() => {}).finally(() => { bookBuilding = null; });
    }
    scheduleVectors();
    return registered;
  }

  const read = db.prepare(`SELECT s.document,s.title,s.page,s.text,s.section,s.section_path AS sectionPath,
    s.source_start AS sourceStart,s.source_end AS sourceEnd,s.source_prefix AS sourcePrefix,s.source_suffix AS sourceSuffix
    FROM ${activeSnippets} WHERE s.id=?`);
  const nextPage = db.prepare(`SELECT s.id FROM ${activeSnippets}
    WHERE s.document=? AND s.page=? AND s.section=? AND s.navigation=0 ORDER BY s.source_start LIMIT 1`);
  const chapterSpans = db.prepare(`SELECT s.id,s.section FROM ${activeSnippets}
    WHERE s.document=? AND s.source_start IS NOT NULL AND s.navigation=0 ORDER BY s.page,s.source_start`);
  const findAnchor = db.prepare(`SELECT s.id FROM ${activeSnippets}
    WHERE s.document=? AND s.page=? AND s.source_start=? AND s.source_end=? AND s.text=?`);

  function readSource(id) {
    const row = read.get(id);
    if (!row) return null;
    const { document, title, page, text, sectionPath, sourceStart, sourceEnd, sourcePrefix, sourceSuffix } = row;
    const anchor = sourceStart === null ? {} : { sectionPath, sourceStart, sourceEnd, sourcePrefix, sourceSuffix };
    return { id, section: row.section, source: { kind: 'library', document, title, page, text, ...anchor } };
  }

  function followingPage(document, first, paired) {
    if (!first || paired || first.section === null) return null;
    const { page, text, sourceSuffix } = first.source;
    if (sourceSuffix?.trim() || !/[\p{L}\p{N},，]$/u.test(text)) return null;
    const next = nextPage.get(document, page + 1, first.section);
    return next ? readSource(next.id) : null;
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
    if (buildingNotes.has(signature + document)) return buildingNotes.get(signature + document);
    const pending = (async () => {
      const vectors = new Float32Array(entries.length * 1024);
      const deadline = AbortSignal.timeout(16_000);
      for (let start = 0; start < entries.length; start += batchSize) {
        const batch = await embed(entries.slice(start, start + batchSize).map(entry => entry.text), deadline);
        batch.forEach((vector, offset) => vectors.set(vector, (start + offset) * 1024));
      }
      if (digest === modelDigest && getDocument.get(document)) {
        db.prepare(`INSERT INTO book_note_vectors VALUES(?,?,?) ON CONFLICT(document)
          DO UPDATE SET signature=excluded.signature,vectors=excluded.vectors`)
          .run(document, signature, vectors);
      }
      return vectors;
    })().catch(() => null).finally(() => buildingNotes.delete(signature + document));
    buildingNotes.set(signature + document, pending);
    return pending;
  }

  function supplementalSources(document, group, sections, entries, vectors, queryVector) {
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
      return hit ? [readSource(hit.id)] : [];
    });
    const descendants = new Set(anchored.length ? anchored.map(hit => hit.section) : [hint.chapter]);
    for (const section of sections) if (descendants.has(section.parent)) descendants.add(section.id);
    const ids = [...descendants].filter(id => Number.isInteger(id));
    if (!ids.length) return anchored;
    const extended = group.query + ' ' + (hint.labels.join(' ') || hint.text.slice(0, 100));
    const regional = rankedSnippets(extended, scope + ` AND s.section IN (${ids.map(() => '?').join(',')})`,
      [document, ...ids], queryVector);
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
  function rankedSnippets(query, scope, args, vector) {
    const words = [...new Set(terms(query))].slice(0, 60);
    const ranking = new Map();
    if (words.length) {
      const expression = words.map(word => `"${word}"`).join(' OR ');
      const hits = db.prepare(`SELECT s.id FROM ${activeSnippets} JOIN keywords ON s.id=keywords.rowid
        WHERE keywords MATCH ? AND ${scope} ORDER BY bm25(keywords, 3, 1) LIMIT 30`).all(expression, ...args);
      hits.forEach(({ id }, index) => ranking.set(id, 1 / (35 + index)));
    }
    if (vector) {
      const rows = db.prepare(`SELECT s.id,s.vector FROM ${activeSnippets} WHERE s.vector IS NOT NULL AND ${scope}`).all(...args);
      const ranked = rows.map(row => {
        const available = new Float32Array(row.vector.buffer, row.vector.byteOffset, vector.length);
        const score = available.reduce((sum, value, index) => sum + value * vector[index], 0);
        return { id: row.id, score };
      }).filter(row => row.score >= 0.38).sort((a, b) => b.score - a.score).slice(0, 30);
      ranked.forEach(({ id }, index) => ranking.set(id, (ranking.get(id) || 0) + 1 / (35 + index)));
    }
    return [...ranking].sort((a, b) => b[1] - a[1]).map(([id]) => readSource(id)).filter(Boolean);
  }

  /** 按资料范围检索，书架跨文档查询保留同源片段上限。 */
  async function search(query, { only, exclude, limit = 5, signal, semantic = true } = {}) {
    await registering;
    signal?.throwIfAborted();
    const scope = only ? 's.document=?' : exclude ? 's.document<>?' : '1';
    const args = only || exclude ? [only || exclude] : [];
    const hasVectors = db.prepare(`SELECT 1 FROM ${activeSnippets} WHERE s.vector IS NOT NULL AND ${scope} LIMIT 1`);
    const vector = semantic && digest && hasVectors.get(...args)
      ? await embed([query], signal).then(([result]) => result, () => null) : null;
    signal?.throwIfAborted();
    const results = [];
    const perDoc = new Map();
    for (const { source } of rankedSnippets(query, scope, args, vector)) {
      const count = perDoc.get(source.document) || 0;
      if (!only && count >= 2) continue;
      perDoc.set(source.document, count + 1);
      results.push(source);
      if (results.length === limit) break;
    }
    return results;
  }

  /** 每条子查询先取一项证据，再补一项不同位置的证据。 */
  async function searchBook(document, queries, signal, { notes = [] } = {}) {
    await registering;
    signal?.throwIfAborted();
    const hasVectors = db.prepare(`SELECT 1 FROM ${activeSnippets}
      WHERE s.vector IS NOT NULL AND s.document=? LIMIT 1`);
    const budget = AbortSignal.timeout(2500);
    const vectors = digest && hasVectors.get(document) ? await embed(queries.map(item => item.query), signal
      ? AbortSignal.any([signal, budget]) : budget).catch(() => []) : [];
    signal?.throwIfAborted();
    const generation = getDocument.get(document)?.active_generation;
    const sections = readSections.all(document);
    const groups = queries.map(({ query, sectionHint }, index) => {
      const hit = matchBookSection(sections, sectionHint);
      const navigation = /目录|目次|版权|出版(?:年|时|日|社)|(?:首次|最初)出版|\bisbn\b|table of contents|copyright|publication date|publisher/iu.test(query);
      const scope = navigation ? 's.document=?' : 's.document=? AND s.navigation=0';
      if (hit) {
        const descendants = new Set([hit.id]);
        for (const section of sections) if (descendants.has(section.parent)) descendants.add(section.id);
        const ids = [...descendants];
        const local = rankedSnippets(query, scope + ` AND s.section IN (${ids.map(() => '?').join(',')})`,
          [document, ...ids], vectors[index]);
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
            return { query, candidates, paired: true, confident, navigation, hinted: true };
          }
          // 定义题优先给出小节开头的原始定义，并保留后续例子用于补证。
          const opening = /定义|概念|是什么|definition|what is/iu.test(query) &&
            local.find(candidate => candidate.section === hit.id && candidate.source.page === hit.page);
          const reasoning = /推导|证明|求导|derivation|proof/iu.test(query) &&
            local.slice(0, 8).find(candidate => /推导|导数|整理|可得|因此|得到/iu.test(candidate.source.text.replace(/\s+/gu, '')));
          const lead = opening || reasoning;
          const candidates = lead ? [lead, ...local.filter(candidate => candidate.id !== lead.id)] : local;
          return { query, candidates, confident: navigation || rawConfident(query, candidates), navigation, hinted: true };
        }
      }
      const candidates = rankedSnippets(query, scope, [document], vectors[index]);
      return { query, candidates, confident: navigation || rawConfident(query, candidates), navigation };
    });
    const weakGroups = groups.filter(group => !group.navigation && !group.confident);
    if (weakGroups.length) {
      const available = typeof notes === 'function' ? await notes() : notes;
      const entries = noteEntries(available);
      const noteEmbeddings = vectors.length ? await waitForLocalSearch(noteVectors(document, entries), signal) : null;
      signal?.throwIfAborted();
      if (getDocument.get(document)?.active_generation !== generation) return searchBook(document, queries, signal);
      for (const [index, group] of groups.entries()) {
        if (group.navigation || group.confident || !entries.length) continue;
        const extra = supplementalSources(document, group, sections, entries, noteEmbeddings, vectors[index]);
        if (extra.length) group.extra = extra;
        if (!group.candidates.length) group.candidates = extra;
      }
    }
    const used = new Set();
    const output = groups.map(({ query, candidates, confident }) => {
      const first = candidates[0];
      if (first) used.add(first.id);
      return { query, confident, sources: first ? [first.source] : [],
        ...(first?.suggestedChapter && { suggestedChapter: first.suggestedChapter }) };
    });
    for (const [index, group] of groups.entries()) {
      const { candidates, extra } = group;
      const first = candidates[0];
      if (!first) continue;
      const preferred = preferredSecond(document, group);
      const next = extra?.find(candidate => !used.has(candidate.id)) ??
        (preferred && !used.has(preferred.id) ? preferred : candidates.find(candidate => !used.has(candidate.id)));
      if (next) {
        used.add(next.id);
        if (next.suggestedChapter) output[index].suggestedChapter = next.suggestedChapter;
        output[index].sources.push(next.source);
      }
    }
    return output;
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

  /** 返回索引覆盖量，供验证和应用状态反馈。 */
  function status() {
    const row = db.prepare(`SELECT count(*) AS total,count(vector) AS indexed FROM ${activeSnippets}`).get();
    const books = Object.fromEntries(db.prepare('SELECT state, count(*) AS count FROM book_index_jobs GROUP BY state')
      .all().map(({ state, count }) => [state, count]));
    return { ...row, mode: digest ? 'hybrid' : 'lexical', books };
  }

  async function checkDependency() {
    const result = await embeddingDependency();
    if (result.state === 'ready' && result.digest !== digest) void refresh().catch(() => {});
    return { state: result.state, model, ...status() };
  }

  return { refresh, search, searchBook, bookChapters, bookHeadings, cancelBook, status, checkDependency };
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
