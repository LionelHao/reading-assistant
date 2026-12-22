import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { digest, device, RagError, type Device, type Book } from '../application/personal-rag.ts';
import type { Source } from '../domain/reading.ts';

export const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const title = z.string().min(1).max(2048);
const kind = z.enum(['pdf', 'txt', 'web', 'epub']);
const manifest = z.object({
  version: z.literal(1),
  projects: digest.optional(),
  books: z.array(
    z.object({
      id: digest,
      kind,
      title,
      created: z.string(),
      size: z.int().positive(),
      article: z.object({ digest }).optional(),
      rag: digest.optional(),
    }),
  ),
});
const info = z.object({ id: digest, kind, title, importedAt: z.string(), finalUrl: z.string().optional() });
const projectData = z.object({
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  rows: z.array(
    z.object({
      kind: z.literal('project'),
      path: z.string(),
      text: z.string(),
      url: z.string(),
      locator: z.string(),
    }),
  ),
});

export async function fileBytes(path: string, limit: number, privateFile = false) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (
      !st.isFile() ||
      st.size > limit ||
      (privateFile && (st.uid !== process.getuid?.() || st.nlink !== 1 || (st.mode & 0o777) !== 0o600))
    )
      throw new RagError('unavailable');
    const bytes = await handle.readFile();
    if (bytes.length !== st.size || bytes.length > limit) throw new RagError('unavailable');
    return bytes;
  } finally {
    await handle.close();
  }
}

async function directory(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new RagError('unavailable');
}
function absent(e: unknown) {
  return e instanceof Error && 'code' in e && e.code === 'ENOENT';
}
function check(value: unknown): asserts value {
  if (!value) throw new RagError('index_stale');
}

async function readCatalog(root: string) {
  const read = async (name: string) =>
    manifest.parse(JSON.parse((await fileBytes(join(root, name), 16 << 20)).toString()));
  const data = await read('catalog.json');
  check(data.books.every((book) => book.kind !== 'epub'));
  try {
    const extra = await read('epubs-v1.json');
    check(extra.books.every((book) => book.kind === 'epub'));
    data.books.push(...extra.books);
  } catch (error) {
    if (!absent(error)) throw error;
  }
  check(new Set(data.books.map((b) => b.id)).size === data.books.length);
  return data;
}

function bookFolder(documents: string, book: Pick<Book, 'kind' | 'id'>) {
  return join(documents, book.kind === 'epub' ? 'epub-' + book.id : book.id);
}

export function createCatalog(home: string, cloudRoot: string, pilot: string) {
  const root = join(cloudRoot, 'books-v1');
  const documents = join(home, 'library', 'documents');
  async function load(grant: Device) {
    await directory(root);
    await directory(join(root, 'excluded'));
    const excluded = new Set(
      (await readdir(join(root, 'excluded'))).map((name) =>
        name.replace(/^\.(.*)\.icloud$/u, '$1').replace(/\.json$/u, ''),
      ),
    );
    const value = await readCatalog(root);
    const books: Book[] = [];
    for (const b of value.books) {
      if (
        !grant.documents.includes(b.id) ||
        !b.rag ||
        b.id === pilot ||
        excluded.has(b.id) ||
        (b.kind === 'web' && !b.article)
      )
        continue;
      const dir = bookFolder(documents, b);
      try {
        await directory(dir);
        const local = info.parse(JSON.parse((await fileBytes(join(dir, 'info.json'), 128 << 10)).toString()));
        const url = local.finalUrl ? URL.parse(local.finalUrl) : null;
        if (url?.hostname === 'mp.weixin.qq.com' && url.pathname === '/mp/wappoc_appmsgcaptcha') continue;
        if (
          b.id !== local.id ||
          b.kind !== local.kind ||
          b.title !== local.title ||
          b.created !== local.importedAt
        )
          continue;
        const body = await lstat(join(dir, 'body.json'));
        if (!body.isFile()) continue;
        books.push({ id: b.id, title: b.title, kind: b.kind, rag: b.rag });
      } catch (error) {
        if (!absent(error)) throw error;
      }
    }
    return { books, projects: value.projects };
  }

  // Verify the same canonical bytes used by portable-rag, without opening a cloud
  // placeholder, calling OCR or trusting snippet coordinates from another version.
  async function locate(book: Book, hits: Source[]) {
    const body = z
      .object({ pages: z.array(z.string()).optional(), text: z.string().optional() })
      .parse(
        JSON.parse(
          (
            await fileBytes(
              join(bookFolder(documents, book), 'body.json'),
              book.kind === 'epub' ? 256 << 20 : 128 << 20,
            )
          ).toString(),
        ),
      );
    const { id, title, kind, rag } = book;
    const pages = body.pages ?? [body.text ?? ''];
    check(hash(JSON.stringify({ id, title, kind, pages })) === rag);
    for (const hit of hits) {
      check(
        hit.kind === 'library' &&
          hit.document === id &&
          hit.title === title &&
          hit.text &&
          hit.text.length <= 10000,
      );
      const page = kind === 'pdf' ? hit.page : 1;
      check(page && Number.isSafeInteger(page) && page >= 1 && page <= pages.length);
      const text = pages[page - 1];
      delete hit.sourcePrefix;
      delete hit.sourceSuffix;
      const start = hit.sourceStart ?? text.indexOf(hit.text);
      check(start >= 0 && text.slice(start, start + hit.text.length) === hit.text);
      // Older TXT indexes have no offsets. Ambiguous duplicates retain the
      // excerpt but never claim a location belonging to a different occurrence.
      if (hit.sourceStart === undefined && text.indexOf(hit.text, start + 1) >= 0) continue;
      if (kind !== 'pdf') {
        hit.start = start;
        hit.end = start + hit.text.length;
      } else {
        hit.sourceStart = start;
        hit.sourceEnd = start + hit.text.length;
      }
    }
  }

  async function verifyProjects(
    expected: string | undefined,
    revision: string,
    names: string[],
    hits: Source[],
  ) {
    check(expected);
    const bytes = await fileBytes(join(root, 'rag-v1.json'), 128 << 20);
    check(hash(bytes) === expected);
    const snapshot = projectData.parse(JSON.parse(bytes.toString()));
    check(revision === snapshot.revision);
    const known = new Set(snapshot.rows.map((row) => row.path.split('/')[1]));
    check(names.every((name) => known.has(name)));
    for (const hit of hits) {
      check(
        hit.path &&
          names.includes(hit.path.split('/')[1]) &&
          hit.kind === 'project' &&
          hit.url?.startsWith('https://github.com/LionelHao/dev-brain/blob/' + revision + '/') &&
          snapshot.rows.some(
            (row) =>
              row.path === hit.path &&
              row.locator === hit.locator &&
              row.url === hit.url &&
              row.text.startsWith(hit.text),
          ),
      );
    }
  }
  return { load, locate, verifyProjects };
}

// A personal device follows the current shared catalogue. Legacy bounded
// grants and the per-query scope filter always keep their original meaning.
export async function personalCollections(cloudRoot: string, grant: Device, includeProjects: boolean) {
  if (!grant.personal) return grant;
  const root = join(cloudRoot, 'books-v1');
  await directory(root);
  const data = await readCatalog(root);
  let projects: string[] = [];
  if (includeProjects && data.projects) {
    const bytes = await fileBytes(join(root, 'rag-v1.json'), 128 << 20);
    check(hash(bytes) === data.projects);
    const snapshot = projectData.parse(JSON.parse(bytes.toString()));
    projects = [...new Set(snapshot.rows.map((row) => row.path.split('/')[1]))];
  }
  return device.parse({ ...grant, documents: data.books.map((book) => book.id), projects });
}
