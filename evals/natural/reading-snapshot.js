import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createShelfSearch } from '../../src/main/shelf-search.js';
import { discussionRecord } from '../../src/main/archive-format.js';
import { noteScope } from '../../src/main/domain/companion-context.ts';
import { archivedRoundUrl } from '../../src/main/domain/discussion-recall.ts';
import { contentTerms } from '../../src/main/ai/rag/evidence-grade.ts';

const file = (path) => JSON.parse(readFileSync(path, 'utf8'));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const blob = (bytes) =>
  createHash('sha1')
    .update('blob ' + Buffer.byteLength(bytes) + '\0')
    .update(bytes)
    .digest('hex');
export class SnapshotError extends Error {}
export function verifySnapshot(ok, reason = '评测样本版本或位置已变化。') {
  if (!ok) throw new SnapshotError(reason);
}

function frozenShelf(home, manifest) {
  const root = join(home, 'library', 'documents');
  const books = readdirSync(root)
    .filter((id) => /^(?:epub-)?[a-f0-9]{64}$/u.test(id))
    .map((dir) => {
      const item = file(join(root, dir, 'info.json'));
      verifySnapshot(dir === (item.kind === 'epub' ? 'epub-' : '') + item.id);
      return { id: item.id, title: item.title, kind: item.kind, importedAt: item.importedAt };
    })
    .sort((a, b) => a.importedAt.localeCompare(b.importedAt));
  // A later import cannot retroactively change the frozen candidate set.
  while (books.length && digest(JSON.stringify(books.map((b) => b.id).sort())) !== manifest.shelf)
    books.pop();
  verifySnapshot(
    books.length && manifest.books.every((b) => books.some((row) => row.id === b.id && row.kind === b.kind)),
    '无法还原冻结书架。',
  );
  const info = (id) => {
    const item = books.find((b) => b.id === id);
    verifySnapshot(item, '该书未纳入冻结书架。');
    return item;
  };
  const text = (id) => {
    const item = info(id);
    const bytes = readFileSync(join(root, (item.kind === 'epub' ? 'epub-' : '') + id, 'body.json'));
    verifySnapshot(
      digest(bytes) === manifest.books.find((b) => b.id === id)?.textSnapshot,
      '选文正文与冻结指纹不符。',
    );
    return { item, body: JSON.parse(bytes.toString()) };
  };
  const list = () => ({ items: books.slice().reverse() });
  return { info, text, list };
}

function openNotes(home, vault, manifest, fallback) {
  const revision = manifest.indexRevision;
  const db = new DatabaseSync(join(home, 'indexes', 'dev-brain.sqlite3'), { readOnly: true });
  try {
    db.exec('BEGIN');
    verifySnapshot(
      db.prepare("SELECT value FROM meta WHERE key='sha'").get()?.value === revision,
      '知识库索引已换版。',
    );
    const paths = db
      .prepare(
        "SELECT DISTINCT path FROM chunks WHERE path LIKE '10-Projects/%' OR path LIKE '30-Knowledge/%' ORDER BY path",
      )
      .all()
      .map((row) => row.path)
      .filter((p) => noteScope(p) === 'work' && !p.split('/').some((part) => part.startsWith('.')));
    const files = Object.keys(manifest.notes);
    const oid = db.prepare('SELECT oid FROM files WHERE path=?');
    for (const key of files)
      verifySnapshot(
        paths.includes(key) && oid.get(key)?.oid === manifest.notes[key],
        '笔记与冻结索引版本不符。',
      );
    const linesFor = (path) => {
      verifySnapshot(files.includes(path));
      const bytes = readFileSync(join(vault, path));
      verifySnapshot(blob(bytes) === manifest.notes[path], '来源笔记已换版。');
      return bytes.toString().split(/\r?\n/u);
    };
    const excerpt = (path, start, end, lines = linesFor(path)) => {
      verifySnapshot(start > 0 && end >= start && end <= lines.length);
      const locator = 'L' + start + '-L' + end;
      return {
        kind: 'project',
        path,
        title: basename(path, '.md'),
        locator,
        url: archivedRoundUrl(revision, path, locator),
        text: lines.slice(start - 1, end).join('\n'),
      };
    };
    // Replay lexical retrieval over the approved, immutable note subset only.
    // Folder counts and project IDs use the original index, not the subset size.
    const windows = db.prepare('SELECT heading,locator FROM chunks WHERE path=? ORDER BY rowid');
    const projectOf = (path) => (path.startsWith('10-Projects/') ? path.split('/')[1] : undefined);
    function ranked(scope, query, exact, inventory = false) {
      const words = contentTerms(query);
      const ranked = [];
      for (const path of scope) {
        const lines = linesFor(path);
        for (const row of windows.all(path)) {
          const loc = row.locator.match(/^L(\d+)-L(\d+)$/u);
          if (!loc) continue;
          // Never count a line as delivered if the model excerpt ended before it.
          const start = Number(loc[1]);
          let end = Number(loc[2]);
          verifySnapshot(start > 0 && end >= start && end <= lines.length);
          const limit = inventory ? 850 : exact ? 1200 : 1000;
          while (end > start && Array.from(lines.slice(start - 1, end).join('\n')).length > limit) end--;
          const hit = excerpt(path, start, end, lines);
          if (Array.from(hit.text).length > limit) continue;
          if (!hit.text.trim()) continue;
          const content = (row.heading + ' ' + hit.text).toLowerCase();
          const score = words.reduce(
            (s, word) =>
              s +
              (content.includes(word) ? word.length ** 2 : 0) +
              (path.toLowerCase().includes(word) ? word.length : 0),
            0,
          );
          if (score || exact || inventory) ranked.push({ score, hit });
        }
      }
      ranked.sort((a, b) => b.score - a.score);
      const selected = [];
      for (const { hit } of ranked) {
        if (!exact && selected.some((s) => s.path === hit.path)) continue;
        if (inventory && selected.some((s) => projectOf(s.path) === projectOf(hit.path))) continue;
        if (!inventory && fallback?.path === hit.path) return fallback.hits;
        selected.push(hit);
        if (selected.length === 4) break;
      }
      return selected;
    }
    const page = (key, rows, offset) => ({
      revision,
      total: rows.length,
      [key]: rows.slice(offset, offset + 30),
    });
    const projects = {
      connected: () => true,
      search(query, project, _overview, signal, _hint, sources, inventory) {
        signal.throwIfAborted();
        if (!sources.work) return { hits: [] };
        if (inventory) {
          const projectIds = [...new Set(paths.map(projectOf).filter(Boolean))];
          const hits = ranked(files.filter(projectOf), query, false, true);
          return { projectIds, projectCount: projectIds.length, hits };
        }
        const hits = ranked(
          files.filter((p) => !project || projectOf(p) === project),
          query,
          false,
        );
        return { hits, note: fallback?.note };
      },
      browseNotes({ op, query, folder, path, offset = 0, revision: requested }, sources, signal) {
        signal.throwIfAborted();
        verifySnapshot(!requested || requested === revision);
        const matches = (s) => s.toLowerCase().includes(query.trim().toLowerCase());
        const visible = sources.work ? paths : [];
        if (op === 'folders') {
          const counts = new Map();
          for (const p of visible) counts.set(dirname(p), (counts.get(dirname(p)) ?? 0) + 1);
          return page(
            'folders',
            [...counts]
              .map(([folder, count]) => ({ folder, count }))
              .filter(
                (x) =>
                  matches(x.folder) ||
                  matches(x.folder.replace('30-Knowledge', '知识笔记').replace('10-Projects', '项目')),
              ),
            offset,
          );
        }
        if (op === 'read') {
          if (!visible.includes(path) || !files.includes(path)) return { revision, hits: [] };
          return { revision, hits: ranked([path], query, true) };
        }
        const documents = visible
          .filter((p) => dirname(p) === folder)
          .map((path) => {
            const title = basename(path, '.md').slice(0, 160);
            const summary =
              op === 'names' || !files.includes(path)
                ? ''
                : windows
                    .all(path)
                    .map((x) => x.heading)
                    .filter(Boolean)
                    .slice(0, 4)
                    .join('、')
                    .slice(0, 100);
            return { path, title, summary };
          })
          .filter((d) => matches(d.title) || matches(d.summary));
        return page('documents', documents, offset);
      },
    };
    return { projects, excerpt, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

function oldSessions(card, manifest, home) {
  if (!['E01', 'E05'].includes(card.id)) return [];
  const sessions = [];
  for (const ref of card.required) {
    const match = ref.match(/场次\s+([a-f0-9]{8})\s+第\s*(\d+)\s*轮/u);
    if (!match) continue;
    const round = Number(match[2]);
    const path = Object.keys(manifest.discussions).find(
      (p) => p.includes('/' + match[1]) && p.endsWith('/第' + String(round).padStart(4, '0') + '轮.md'),
    );
    const sessionId = path?.split('/').at(-2);
    verifySnapshot(sessionId && /^[a-f0-9-]{36}$/u.test(sessionId));
    verifySnapshot(!existsSync(join(home, 'discussions', '.removed', sessionId)), '旧话已撤回。');
    const session = file(join(home, 'discussions', sessionId + '.json'));
    const turn = session.turns[round - 1];
    const folder = path.split('/讨论/')[0];
    const [row] = discussionRecord(
      { ...session, sessionId, index: round - 1, turn },
      { folder, text: folder + '/全文.txt' },
    );
    verifySnapshot(
      session.id === sessionId && row.path === path && blob(row.bytes) === manifest.discussions[path],
      '旧场次已变更，无法核实原话。',
    );
    // Preserve the source round number while excluding every other local turn.
    session.turns = Array.from({ length: round }, (_, i) =>
      i === round - 1 ? turn : { question: '', reply: '', state: 'failed' },
    );
    sessions.push(session);
  }
  verifySnapshot(sessions.length === 2, '跨场对照缺少已冻结的旧话。');
  return sessions;
}

export function openReading(
  card,
  {
    manifest,
    home = join(homedir(), 'Library', 'Application Support', '阅读助理'),
    vault = join(homedir(), 'vaults', 'dev-brain'),
  },
) {
  const library = frozenShelf(home, manifest);
  const past = oldSessions(card, manifest, home);
  const { document, locator, page } = card.source;
  const location = locator.match(/正文第\s*(\d+)[–-](\d+)\s*字符/u);
  verifySnapshot(location);
  const anchor = { text: card.materials[0], page, start: Number(location[1]) - 1, end: Number(location[2]) };
  const { body } = library.text(document);
  verifySnapshot(
    (page ? body.pages[page - 1] : body.text).slice(anchor.start, anchor.end) === anchor.text,
    '划线与原书不匹配。',
  );
  const fallback = card.id === 'F01' ? {} : undefined;
  let shelf, notes, problem;
  function protect(fn) {
    return async (...args) => {
      try {
        return await fn(...args);
      } catch (error) {
        problem = error;
        throw error;
      }
    };
  }
  const bookIndex = () =>
    (shelf ??= createShelfSearch(join(home, 'indexes', 'shelf.sqlite3'), null, { readOnly: true }));
  const noteIndex = () => (notes ??= openNotes(home, vault, manifest, fallback));
  const sources = {
    past,
    library,
    anchor,
    fallback,
    shelf: {
      search: protect((query, options) => bookIndex().search(query, { ...options, mode: 'keyword' })),
      searchBook: protect((id, queries, signal) =>
        bookIndex().searchBook(id, queries, signal, { mode: 'keyword' }),
      ),
    },
    projects: {
      connected: () => true,
      search: protect((...args) => noteIndex().projects.search(...args)),
      browseNotes: protect((...args) => noteIndex().projects.browseNotes(...args)),
    },
    assertHealthy() {
      if (problem) throw problem;
    },
    close() {
      shelf?.close();
      notes?.close();
    },
  };
  // Parse only verified ranges, never forward the accompanying review prose.
  function excerpts() {
    const ref = card.required.find((row) => row.includes('.md · '));
    const path = ref?.match(/^(.+?\.md)\s*·/u)?.[1];
    verifySnapshot(path);
    const ranges = [...ref.matchAll(/第\s*(\d+)(?:[–-](\d+))?\s*行/gu)];
    verifySnapshot(ranges.length);
    return ranges.map(([, start, end]) => noteIndex().excerpt(path, Number(start), Number(end ?? start)));
  }
  return { ...sources, excerpts };
}
