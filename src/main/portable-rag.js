import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import ReadingRAG from '../shared/reading-rag.cjs';
import { promptAsset } from './ai/prompts/index.ts';

function pack(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  return { value, bytes, digest: createHash('sha256').update(bytes).digest('hex') };
}

export function createPortableRag(library, projects) {
  const cachedBooks = new Map();
  let cachedProjects;
  let catalog;
  async function book(item) {
    const info = await stat(library.bodyPath(item.id));
    const key = [info.ino, info.mtimeMs, info.size, item.title].join('/');
    if (cachedBooks.get(item.id)?.key === key) return cachedBooks.get(item.id).data;
    const { body } = await library.text(item.id);
    const data = pack({
      id: item.id,
      title: item.title,
      kind: item.kind,
      pages: body.pages || [body.text || ''],
    });
    cachedBooks.set(item.id, { key, data });
    return data;
  }
  async function projectData() {
    try {
      const key = await projects.snapshotVersion();
      if (key === null) {
        cachedProjects = undefined;
        return null;
      }
      if (cachedProjects?.key === key) return cachedProjects.data;
      const data = pack(await projects.exportSnapshot(key));
      cachedProjects = { key, data };
      return data;
    } catch (error) {
      cachedProjects = undefined;
      throw error;
    }
  }
  // The shared catalogue bounds cross-document access before either ranker sees a passage.
  function allowsDocument(origin, document) {
    // Before the first verified catalog, a shared session cannot quote an EPUB.
    if (origin !== document && library.isEpub?.(document) && !catalog?.has(document)) return false;
    return !catalog?.has(origin) || catalog.has(document);
  }
  async function prepare(request, signal) {
    signal?.throwIfAborted();
    const mode = request.retrieval?.scope ?? ReadingRAG.scope(request.question);
    const items = ['projects', 'selection'].includes(mode) ? [] : (await library.list()).items;
    const books = await Promise.all(
      items
        .filter(
          (item) =>
            ['pdf', 'txt', 'epub', 'web'].includes(item.kind) &&
            allowsDocument(request.document, item.id) &&
            (mode !== 'current' || item.id === request.document) &&
            (mode !== 'other' || item.id !== request.document),
        )
        .map(async (item) => {
          signal?.throwIfAborted();
          return (await book(item)).value;
        }),
    );
    signal?.throwIfAborted();
    const snapshot = ['projects', 'all'].includes(mode) ? await projectData() : null;
    signal?.throwIfAborted();
    return ReadingRAG.prepare(request, books, snapshot?.value.rows || [], promptAsset('portable.answer'));
  }
  return {
    book,
    projectData,
    allowsDocument,
    archiveVersions(origin) {
      return catalog?.has(origin) ? [...catalog].map((id) => id.slice(0, 12)) : undefined;
    },
    // Archives carry a short version. A restricted catalogue must resolve it
    // to exactly one visible book before an archive-only exchange is eligible.
    allowsArchivedVersion(origin, version) {
      return !catalog?.has(origin) || [...catalog].filter((id) => id.startsWith(version)).length === 1;
    },
    prepare,
    setCatalog(books) {
      catalog = new Set(books.map((book) => book.id));
    },
  };
}
