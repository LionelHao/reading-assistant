import { z } from 'zod';
import { allowedNote } from '../domain/companion-context.ts';
import { excerptSchema } from '../application/writing-input.ts';

const notes = new Set(['work', 'daily', 'inbox', 'viewpoints']);
const sha256 = /^[a-f0-9]{64}$/u;
const commit = /^[a-f0-9]{40}$/u;
const text = z.string().trim().min(1);
const article = z.object({ id: z.uuid(), version: z.int().positive(), title: text, body: z.string().min(1) });
const book = z.object({
  id: z.string().regex(sha256),
  title: text,
  importedAt: z.iso.datetime(),
  kind: z.enum(['pdf', 'txt', 'web', 'epub']),
});
const hit = z.object({
  kind: z.literal('library'),
  document: z.string(),
  text: z.string().min(1).max(5000),
  page: z.int().positive().nullish(),
});
const note = z.object({
  kind: z.literal('project'),
  path: z.string(),
  title: text,
  text: text.max(5000),
  locator: z.string(),
  url: z.string(),
});

function scope(source) {
  return {
    current: false,
    shelf: false,
    work: false,
    daily: false,
    inbox: false,
    viewpoints: false,
    [source]: true,
  };
}

// 只从可核对的完整本机索引取材。日记、收件箱还要在镜像设置中开启。
function revision(status, source) {
  if (
    status?.current !== true ||
    typeof status.indexedSha !== 'string' ||
    status.error ||
    !commit.test(status.indexedSha) ||
    status.mirrorSha !== status.indexedSha
  )
    return;
  if (
    ['daily', 'inbox'].includes(source) &&
    (status.preferences?.[source] !== true || status.indexedPreferences?.[source] !== true)
  )
    return;
  return status.indexedSha;
}

function allowedPath(path, locator, source) {
  const lines = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/u.exec(locator);
  return Boolean(
    lines &&
    (!lines[2] || Number(lines[2]) >= Number(lines[1])) &&
    /^(?:10-Projects|20-Areas|30-Knowledge|40-Resources|50-Atlas|Daily|00-Inbox)\/.+\.md$/u.test(path) &&
    !/\p{Cc}|\/(?:讨论|个人作品|\.[^/]*)\//u.test(path) &&
    allowedNote({ kind: 'project', path }, scope(source)),
  );
}

function pinned(row, stamp) {
  const url = URL.parse(row.url);
  if (
    url?.origin !== 'https://github.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash !== '#' + row.locator
  )
    return false;
  try {
    return decodeURIComponent(url.pathname) === '/LionelHao/dev-brain/blob/' + stamp + '/' + row.path;
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
}

const characters = (start, length) => '第 ' + (start + 1) + '–' + (start + length) + ' 字';

function matchWork({ id, version, title, body }, query) {
  const words = query.split(/[\s，。、,]+/u).filter(Boolean);
  for (const word of new Set([query, ...words])) {
    const start = body.indexOf(word);
    if (start < 0 && !title.includes(word)) continue;
    const from = Math.max(0, start - 360);
    const text = body.slice(from, from + 1200);
    return {
      source: 'works',
      title,
      text,
      origin: id,
      stamp: String(version),
      locator: characters(from, text.length),
    };
  }
}

/** 写作的查阅开关独立存放。阅读偏好、讨论记录和远程同步均不参与查阅。 */
export function createWritingSources({ library, portable, shelf, projects, store, sync }) {
  const grants = () => new Set(store.list().sources);
  const published = () => z.array(article).parse(store.publishedWorks());

  async function catalog() {
    const books = new Map();
    for (const row of (await library.list()).items) {
      const parsed = book.safeParse(row);
      if (parsed.success && portable.allowsDocument('', parsed.data.id) === true)
        books.set(parsed.data.id, parsed.data);
    }
    return books;
  }

  async function searchShelf(query, signal) {
    const books = await catalog();
    signal.throwIfAborted();
    if (!books.size || !grants().has('shelf')) return [];
    const matches = await shelf.search(query, {
      allowedDocuments: [...books.keys()],
      limit: 4,
      perDocumentLimit: 2,
      distinctPages: true,
      signal,
    });
    const found = [];
    for (const row of matches) {
      signal.throwIfAborted();
      const parsed = hit.safeParse(row);
      if (!parsed.success) continue;
      const { document, page, text } = parsed.data;
      const info = books.get(document);
      if (!info || portable.allowsDocument('', document) !== true || !grants().has('shelf')) continue;
      let locator;
      if (info.kind === 'pdf') {
        if (!page) continue;
        locator = '第 ' + page + ' 页';
      } else {
        // TXT 和网页的跨书检索没有字符偏移。仅在已获准的原版本里核对位置。
        const { body } = await library.text(document);
        const start = body.text?.indexOf(text);
        if (start === undefined || start < 0) continue;
        locator = characters(start, text.length);
      }
      found.push({
        source: 'shelf',
        title: info.title,
        text,
        origin: document,
        stamp: info.importedAt,
        locator,
      });
      if (found.length === 4) break;
    }
    return found;
  }

  async function searchNotes(source, query, signal) {
    const stamp = revision(await projects.vaultStatus(), source);
    signal.throwIfAborted();
    if (!stamp || !grants().has(source)) return [];
    // allowStale 选择不触发远端检查/刷新任务的本地查询。前后都要求镜像与索引完全一致。
    const result = await projects.search(query, undefined, false, signal, '', scope(source), false, {
      allowStale: true,
    });
    signal.throwIfAborted();
    return result.hits
      .flatMap((row) => {
        const parsed = note.safeParse(row);
        if (!parsed.success) return [];
        const { title, text, path, locator } = parsed.data;
        if (!allowedPath(path, locator, source) || !pinned(parsed.data, stamp)) return [];
        return [{ source, title, text, origin: path, stamp, locator }];
      })
      .slice(0, 4);
  }

  async function current(items) {
    if (!items.length) return [];
    const allowed = grants();
    const needed = new Set(items.map((i) => i.source).filter((s) => allowed.has(s)));
    const [books, status] = await Promise.all([
      needed.has('shelf') ? catalog() : undefined,
      [...needed].some((s) => notes.has(s)) ? projects.vaultStatus() : undefined,
    ]);
    const active = grants();
    const works = needed.has('works') && active.has('works') ? published() : [];
    return items.map((item) => {
      const { source, title, text, origin, stamp, locator } = item;
      if (
        !needed.has(source) ||
        !active.has(source) ||
        !excerptSchema.safeParse({ source, title, text, origin, stamp, locator }).success
      )
        return false;
      if (source === 'shelf') {
        const info = books?.get(origin);
        return (
          info?.importedAt === stamp && info.title === title && portable.allowsDocument('', origin) === true
        );
      }
      if (source === 'works')
        return works.some(
          (w) => w.id === origin && w.title === title && String(w.version) === stamp && w.body.includes(text),
        );
      return notes.has(source) && revision(status, source) === stamp && allowedPath(origin, locator, source);
    });
  }

  async function retrieve(source, query, signal) {
    signal.throwIfAborted();
    if (!grants().has(source) || typeof query !== 'string' || !query.trim() || query.length > 500) return [];
    let items;
    if (source === 'shelf') items = await searchShelf(query.trim(), signal);
    else if (source === 'works')
      return published()
        .map((w) => matchWork(w, query.trim()))
        .filter(Boolean)
        .slice(0, 4);
    else if (notes.has(source)) items = await searchNotes(source, query.trim(), signal);
    else return [];
    signal.throwIfAborted();
    const valid = await current(items);
    signal.throwIfAborted();
    return items.filter((_, i) => valid[i]);
  }

  function viewpoint(id) {
    // 作者主动带入一条本地已提炼的观点。无论同步结果，均不带出原话、划线或资料权限。
    if (typeof id !== 'string' || !sha256.test(id)) return;
    const rows = sync.viewpoints().filter((row) => row.id === id);
    if (rows.length !== 1) return;
    const parsed = z.object({ title: text, markdown: text }).safeParse(rows[0]);
    if (parsed.success) return { title: parsed.data.title, text: parsed.data.markdown };
  }
  return { retrieve, current, viewpoint };
}
