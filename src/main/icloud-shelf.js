import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sourcesForTransfer } from './web-citation.js';

const digest = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sameJSON = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (a, b) => a.id.localeCompare(b.id);

async function json(path, limit = 16 * 1024 * 1024) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > limit) throw new Error('云盘记录格式或大小不符。');
  return JSON.parse(await readFile(path, 'utf8'));
}
async function exists(path) {
  try { return (await lstat(path)).isFile(); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
async function atomic(path, write) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try { await write(temp); await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}
const writeJSON = (path, value) => atomic(path, temp => writeFile(temp, JSON.stringify(value), { mode: 0o600 }));

async function publishSnapshot(dir, data, previous) {
  const name = 'rag-v1.json';
  const target = join(dir, name);
  if (data.digest !== previous || !await exists(target) && !await exists(join(dir, '.' + name + '.icloud'))) {
    await atomic(target, temp => writeFile(temp, data.bytes, { mode: 0o600 }));
  }
  return data.digest;
}

// Web imports already contain a sanitized HTML snapshot with local data images.
async function publishOriginal(dir, item, library, previous) {
  const web = item.kind === 'web';
  const name = web ? 'article-v1.json' : 'original.' + item.kind;
  const path = web ? library.bodyPath(item.id) : library.originalPath(item.id);
  const size = (await lstat(path)).size;
  const target = join(dir, name);
  const present = await exists(target) || await exists(join(dir, '.' + name + '.icloud'));
  if (!web) {
    if (!present) await atomic(target, temp => copyFile(path, temp, constants.COPYFILE_FICLONE));
    return {size};
  }
  let digest = previous?.article?.digest;
  if (!present || !digest || previous.size !== size) {
    const bytes = await readFile(path);
    digest = createHash('sha256').update(bytes).digest('hex');
    await atomic(target, temp => writeFile(temp, bytes, {mode:0o600}));
  }
  return {size, article:{digest, url:item.finalUrl || item.source, byline:item.byline || ''}};
}

function phoneSources(turn, anchor, item) {
  if (!Array.isArray(turn.sources)) return [{ ...anchor, kind:'library', document:item.id, title:item.title, number:1 }];
  const seen = new Set();
  const sources = sourcesForTransfer(turn);
  for (const source of sources) {
    const validTarget = source?.kind === 'library' ? digest.test(source.document) :
      source?.kind === 'web' || (source?.kind === 'project' && typeof source.url === 'string' && source.url.startsWith('https://github.com/'));
    if (!validTarget || !Number.isSafeInteger(source.number) || source.number < 1 || seen.has(source.number) ||
        typeof source.text !== 'string' || !source.text || typeof source.title !== 'string') {
      throw new Error('讨论引用不完整。');
    }
    seen.add(source.number);
  }
  return sources;
}

// v1 phones consume these fields. Diagnostics, search queries and candidates stay on the originating host.
function cloudTurn(turn, sources) {
  const { id, question, reply, state, createdAt, retryOf, truncated } = turn;
  return { id, question, reply, state, createdAt, sources, ...(retryOf && { retryOf }), ...(truncated && { truncated }) };
}

// Older phones validate the entire v1 manifest, so retain the separate EPUB catalog.
async function publishEpubs(root, library, items, blocked, notes, exchange, retained) {
  const path = join(root, 'epubs-v1.json');
  const previous = await json(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (previous && (previous.version !== 1 || !Array.isArray(previous.books))) {
    throw new Error('EPUB 书架清单版本不符。');
  }
  const books = (previous?.books ?? []).filter(retained);
  for (const item of items) {
    if (item.kind !== 'epub' || blocked.has(item.id) || !digest.test(item.id)) continue;
    const old = previous?.books.find(book => book.id === item.id);
    try {
      const dir = join(root, item.id);
      await mkdir(dir, {recursive:true});
      if (!(await lstat(dir)).isDirectory()) throw new Error('EPUB 云盘目录无效。');
      const original = library.originalPath(item.id);
      const body = library.bodyPath(item.id);
      const source = await lstat(original), snapshot = await lstat(body);
      if (!source.isFile() || !snapshot.isFile() || !source.size || !snapshot.size ||
          source.size > 128 * 1024 ** 2 || snapshot.size > 256 * 1024 ** 2) {
        throw new Error('EPUB 原件或正文大小无效。');
      }
      const complete = async (name, size) => {
        if (await exists(join(dir, '.' + name + '.icloud'))) return true;
        const file = join(dir, name);
        return await exists(file) && (await lstat(file)).size === size;
      };
      const ready = old?.size === source.size && old.epub?.size === snapshot.size &&
        digest.test(old.epub.digest) && await complete('original.epub', source.size) &&
        await complete('epub-v1.json', snapshot.size);
      let hash = old?.epub?.digest;
      if (!ready) {
        const bytes = await readFile(original);
        if (createHash('sha256').update('epub\0').update(bytes).digest('hex') !== item.id) {
          throw new Error('EPUB 原件校验失败。');
        }
        const data = await readFile(body);
        hash = createHash('sha256').update(data).digest('hex');
        await atomic(join(dir, 'original.epub'), temp => writeFile(temp, bytes, {mode:0o600}));
        await atomic(join(dir, 'epub-v1.json'), temp => writeFile(temp, data, {mode:0o600}));
      }
      const book = {id:item.id, kind:'epub', title:item.title, created:item.importedAt, size:source.size,
        marks:[], epub:{digest:hash, size:snapshot.size, byline:item.byline || ''}};
      await exchange(item, dir, book, old);
      books.push(book);
    } catch (error) {
      notes.push(item.title + '：' + error.message);
      if (old) books.push(old);
    }
  }
  const manifest = {version:1, books:books.sort(sorted)};
  if ((books.length || previous) && !sameJSON(previous, manifest)) await writeJSON(path, manifest);
  return books;
}

// Only the Mac publishes the catalog. Phones publish turns for catalogued books.
// A missing mount or incomplete download must never turn into an empty catalog.
export function createCloudShelf(folder, library, store, onChange = () => {}, portable) {
  let pending;
  let publishedArticles;
  const root = join(folder, 'books-v1');
  const excluded = join(root, 'excluded');
  const receipts = new Set();
  async function run() {
    const parent = await lstat(dirname(folder));
    if (!parent.isDirectory()) throw new Error('等待 iCloud 云盘。');
    await mkdir(folder, { recursive: true });
    const stat = await lstat(folder);
    if (!stat.isDirectory()) throw new Error('等待 iCloud 书架目录。');
    await mkdir(excluded, { recursive: true });
    const blocked = new Set((await readdir(excluded)).map(name => name.replace(/^\.(.*)\.icloud$/, '$1').replace(/\.json$/, '')).filter(id => digest.test(id)));
    const catalog = [];
    const notes = [];
    let received = 0;
    const sessions = await store.all();
    const local = new Map(sessions.map(s => [s.id, s]));
    const previous = await json(join(root, 'catalog.json')).catch(e => { if (e.code === 'ENOENT') return { books: [] }; throw e; });
    const { items,localRemovals=[] } = await library.list();
    // A Mac-only removal leaves the already published cloud book intact.
    const removed = new Set(localRemovals);
    for(const item of items) removed.delete(item.id);
    const retained = book=>removed.has(book.id) && !blocked.has(book.id);
    catalog.push(...previous.books.filter(retained));
    async function exchange(item, dir, meta, previousBook) {
      if (portable) {
        const old = previousBook?.rag;
        try { meta.rag = await publishSnapshot(dir, await portable.book(item), old); }
        catch (error) { if (old) meta.rag = old; notes.push(item.title + '：' + error.message); }
      }
      const files = new Set(await readdir(dir));
      for (const session of sessions.filter(s => s.document === item.id)) {
        if (item.kind === 'epub' && session.anchor?.highlighted && !session.turns.length && uuid.test(session.id)) {
          (meta.marks ??= []).push({session:session.id, anchor:session.anchor});
        }
        for (const turn of session.turns) {
          if (session.highlight || turn.personalHighlights || turn.state === 'streaming' || !uuid.test(turn.id)) continue;
          if (turn.sources?.some(source => source.kind === 'library' && blocked.has(source.document))) continue;
          const name = turn.id + '.json';
          if (files.has(name) || files.has('.' + name + '.icloud')) continue;
          await writeJSON(join(dir, name), { version: 1, document: item.id, session: session.id,
            author: turn.pilotAuthor === 'iphone' ? 'iphone' : 'mac', anchor: session.anchor,
            turn: cloudTurn(turn, Array.isArray(turn.sources) ? sourcesForTransfer(turn) : phoneSources(turn, session.anchor, item)) });
        }
      }
      for (const name of files) {
        const id = name.slice(0, -5);
        if (!name.endsWith('.json') || !uuid.test(id) || receipts.has(item.id + id)) continue;
        try {
          const event = await json(join(dir, name));
          if (event.version !== 1 || event.document !== item.id || !uuid.test(event.session) || event.turn?.id !== id) {
            throw new Error('讨论标识不匹配。');
          }
          if (event.author === 'mac') { receipts.add(item.id + id); continue; }
          if (event.author !== 'iphone') throw new Error('讨论来源不符。');
          const { anchor, turn } = event;
          if (!anchor || typeof anchor.text !== 'string' || !['complete','interrupted','failed','cancelled'].includes(turn.state) ||
              typeof turn.question !== 'string' || typeof turn.reply !== 'string' || !Number.isFinite(Date.parse(turn.createdAt))) {
            throw new Error('讨论内容不完整。');
          }
          if (!local.get(event.session)?.turns.some(t => t.id === id)) {
            // A deleted desktop discussion has a durable local receipt; cloud history is append-only.
            if (await store.wasRemoved(event.session)) continue;
            const imported = { ...cloudTurn(turn, phoneSources(turn, anchor, item)), pilotAuthor: 'iphone' };
            if (await store.mergeCloudTurn(item.id, event.session, anchor, imported)) received++;
          }
          receipts.add(item.id + id);
        } catch (e) { notes.push(item.title + '：' + e.message); }
      }
    }
    for (const item of items) {
      if (!['pdf', 'txt', 'web'].includes(item.kind) || blocked.has(item.id)) continue;
      const dir = join(root, item.id);
      try {
        await mkdir(dir, { recursive: true });
        const previousBook = previous.books.find(book => book.id === item.id);
        const original = await publishOriginal(dir, item, library, previousBook);
        catalog.push({id:item.id, kind:item.kind, title:item.title, created:item.importedAt, ...original});
        await exchange(item, dir, catalog.at(-1), previousBook);
      } catch (e) {
        notes.push(item.title + '：' + e.message);
        const old = previous.books.find(book => book.id === item.id);
        if (old && !catalog.some(book => book.id === item.id)) catalog.push(old);
      }
    }
    catalog.sort(sorted);
    let epubs = [];
    try { epubs = await publishEpubs(root, library, items, blocked, notes, exchange,retained); }
    catch (error) { notes.push(error.message); }
    portable?.setCatalog([...catalog, ...epubs]);
    // Keep the previous bytes for recovery, but only advertise a snapshot
    // that still has a verified, current project source on this sync.
    let projects;
    if (portable) {
      try {
        const snapshot = await portable.projectData();
        if (snapshot) projects = await publishSnapshot(root, snapshot, previous.projects);
      } catch (error) { notes.push('项目知识库：' + error.message); }
    }
    const manifest = {version:1, books:catalog, ...(projects && {projects})};
    if (!sameJSON(manifest, previous)) await writeJSON(join(root, 'catalog.json'), manifest);
    publishedArticles = new Set(catalog.filter(book => book.article?.digest).map(book => book.id));
    if (received) onChange();
    return { changed: received > 0, message: '已纳入 ' + (catalog.length + epubs.length) + ' 份资料。' + (notes.length ? '待重试：' + notes[0] : '资料和讨论自动同步。') };
  }
  return {
    hasArticle: id => publishedArticles?.has(id) ?? false,
    refresh: () => pending ??= run().finally(() => { pending = undefined; }),
  };
}
