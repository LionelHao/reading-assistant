import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { streamModel } from './llm.ts';
import { modelConfiguration } from './model-settings.ts';
import { chapterPromptRevision as revision } from './ai/prompts/index.ts';
import { splitSpans } from './ai/graphs/chapter-draft.ts';
import { runChapter } from './ai/graphs/chapter.ts';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function matchesPage(source, pages) {
  const page = pages?.[source.page - 1];
  return typeof page === 'string' && Number.isInteger(source.sourceStart) && Number.isInteger(source.sourceEnd) &&
    source.sourceStart >= 0 && source.sourceEnd > source.sourceStart &&
    source.sourceEnd <= page.length && page.slice(source.sourceStart, source.sourceEnd) === source.text;
}

/** 本机可恢复的提炼队列。每次只处理一个章节，模型输出逐批提交。 */
export function createChapterStudy(path, library, shelf, { generate = streamModel, configuration = modelConfiguration } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS chapter_study(
      key TEXT PRIMARY KEY, document TEXT NOT NULL, chapter INTEGER NOT NULL, model TEXT NOT NULL,
      state TEXT NOT NULL, priority INTEGER NOT NULL, checkpoint TEXT NOT NULL, result TEXT, error TEXT
    );
    CREATE INDEX IF NOT EXISTS chapter_study_document ON chapter_study(document);
    UPDATE chapter_study SET state='paused' WHERE state IN ('queued','running');
  `);
  const get = db.prepare('SELECT * FROM chapter_study WHERE key=?');
  const next = db.prepare("SELECT * FROM chapter_study WHERE state='queued' ORDER BY priority DESC,rowid LIMIT 1");
  const insert = db.prepare(`INSERT INTO chapter_study VALUES(?,?,?,?,'queued',?,'{"batches":[],"merges":{},"runs":[]}',NULL,NULL)
    ON CONFLICT(key) DO UPDATE SET state='queued',priority=max(priority,excluded.priority),error=NULL
    WHERE state NOT IN ('ready','running')`);
  const claim = db.prepare("UPDATE chapter_study SET state='running' WHERE key=? AND state='queued'");
  const update = db.prepare("UPDATE chapter_study SET state=?,checkpoint=?,result=?,error=? WHERE key=? AND state='running'");
  let worker;
  let active;

  function modelKey() {
    const config = configuration();
    return digest([config.baseUrl, config.model]);
  }

  function catalog(document) {
    const identity = modelKey();
    return shelf.bookChapters(document).map(chapter => ({
      ...chapter, model: identity,
      key: digest([revision, identity, document, chapter.path,
        chapter.spans.map(span => [span.page, span.sourceStart, span.sourceEnd, span.text])]),
    }));
  }

  function presentation(chapter, row) {
    const resolve = entry => ({
      ...entry, sources: entry.refs.map(ref => chapter.spans[ref - 1]).filter(Boolean),
    });
    const result = row?.result && JSON.parse(row.result);
    const checkpoint = row && JSON.parse(row.checkpoint);
    return {
      chapter: chapter.id, title: chapter.title, page: chapter.page, lastPage: chapter.lastPage, key: chapter.key,
      state: row?.state || 'missing', error: row?.error,
      batches: splitSpans(chapter.spans).length, completed: checkpoint?.batches.length || 0,
      usage: checkpoint?.runs || [],
      ...(result && { summary: result.summary.map(resolve), points: result.points.map(resolve) }),
    };
  }

  function view(document) {
    const chapters = catalog(document).map(chapter => presentation(chapter, get.get(chapter.key)));
    return { chapters, ready: chapters.filter(chapter => chapter.state === 'ready').length, total: chapters.length };
  }

  function ready(document) {
    return catalog(document).flatMap(chapter => {
      const row = get.get(chapter.key);
      return row?.state === 'ready' ? [presentation(chapter, row)] : [];
    });
  }

  /** 两种对照使用相同的每章原文配额。提炼条目只提供结构和候选出处。 */
  function overview(document, pages, augmented) {
    return catalog(document).map((chapter, index) => {
      const row = augmented ? get.get(chapter.key) : null;
      const note = row?.state === 'ready' ? presentation(chapter, row) : null;
      const sources = [];
      const spans = chapter.spans.filter(span => span.text.length >= 100);
      if (index < 20) {
        const anchored = note?.summary.flatMap(entry => entry.sources) || [];
        const raw = spans.length ? spans : chapter.spans;
        for (const source of [...anchored, raw[0], raw[Math.floor(raw.length / 2)]]) {
          if (!source || !matchesPage(source, pages) || sources.some(other => other.page === source.page)) continue;
          sources.push(source);
          if (sources.length === 2) break;
        }
      }
      return { title: chapter.title, page: chapter.page, ready: Boolean(note), sources,
        summary: index < 20 && note ? note.summary.map(entry => entry.text) : [] };
    });
  }

  async function process(row, signal) {
    const checkpoint = JSON.parse(row.checkpoint);
    const persist = (state, result = null, error = null) => update.run(state, JSON.stringify(checkpoint),
      result && JSON.stringify(result), error, row.key);
    if (!claim.run(row.key).changes) return;
    try {
      const { item, body } = await library.text(row.document);
      const chapter = item.kind === 'pdf' && catalog(row.document).find(entry => entry.key === row.key);
      if (!chapter || chapter.spans.some(span => !matchesPage(span, body.pages))) {
        throw new Error('章节原文或模型设置已变化，请重新选择章节。');
      }
      const draft = await runChapter({
        title: chapter.title, batches: splitSpans(chapter.spans), checkpoint, signal, generate,
        persist: () => persist('running'),
        checkModel() {
          if (modelKey() !== row.model) throw new Error('模型设置已变化，请重新选择章节。');
        },
      });
      persist('ready', draft);
    } catch (error) {
      persist(signal.aborted ? 'paused' : 'failed', null, signal.aborted ? null : error.message);
    }
  }

  function schedule() {
    if (worker) return;
    worker = (async () => {
      for (let row = next.get(); row; row = next.get()) {
        const controller = new AbortController();
        active = { row, controller };
        await process(row, controller.signal);
      }
    })().finally(() => {
      active = null;
      worker = null;
      if (next.get()) schedule();
    });
  }

  async function start(document, chapterId = null) {
    const { item } = await library.text(document);
    if (item.kind !== 'pdf') throw new Error('章节提炼支持已建立章节索引的 PDF。');
    if (!configuration().apiKey) throw new Error('请先在设置中配置模型。');
    const chapters = catalog(document);
    const selected = chapterId === null ? chapters : chapters.filter(chapter => chapter.id === chapterId);
    if (!selected.length) throw new Error('章节尚未就绪，请等索引完成后重试。');
    for (const chapter of selected) insert.run(chapter.key, document, chapter.id, chapter.model, chapterId === null ? 0 : 1);
    schedule();
    return view(document);
  }

  function cancel(document, chapterId = null) {
    const scope = chapterId === null ? '' : ' AND chapter=?';
    db.prepare("UPDATE chapter_study SET state='paused' WHERE state='queued' AND document=?" + scope)
      .run(...(chapterId === null ? [document] : [document, chapterId]));
    if (active?.row.document === document && (chapterId === null || active.row.chapter === chapterId)) {
      active.controller.abort();
    }
  }

  function remove(document) {
    cancel(document);
    db.prepare('DELETE FROM chapter_study WHERE document=?').run(document);
  }

  return { view, ready, overview, start, cancel, remove };
}
