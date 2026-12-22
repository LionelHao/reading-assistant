import { z } from 'zod';
import { hasNotes, noteFolderScope, noteScope, type NoteScope } from '../domain/companion-context.ts';
import type { CompanionSources } from '../domain/companions.ts';

const roots = new Map([
  ['10-Projects', '项目'],
  ['20-Areas', '领域'],
  ['30-Knowledge', '知识笔记'],
  ['40-Archive', '归档'],
  ['40-Resources', '参考资料'],
  ['50-Atlas', '主题地图'],
  ['Daily', '日记'],
  ['00-Inbox', '收件箱'],
]);

const text = (limit: number) => z.string().refine((s) => Array.from(s).length <= limit);
const path = text(1024).refine(
  (s) =>
    roots.has(s.split('/')[0]) &&
    s.split('/').every((p) => p && !p.startsWith('.') && !/[\\\p{Cc}]/u.test(p)),
);
const revision = z.string().regex(/^[0-9a-f]{40}$/);
const page = { query: z.string().max(500), offset: z.int().min(0).max(1_000_000) };
export const browseRequest = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('folders'), ...page }),
  z.strictObject({ op: z.enum(['documents', 'names']), folder: path, revision, ...page }),
  z.strictObject({ op: z.literal('read'), path, revision, query: z.string().trim().min(1).max(500) }),
]);

export type BrowseNotes = (
  request: z.infer<typeof browseRequest>,
  scope: CompanionSources,
  signal: AbortSignal,
) => Promise<unknown>;

const listing = z.strictObject({ revision, total: z.int().nonnegative() });
const folders = listing.extend({
  folders: z.array(z.strictObject({ folder: path, count: z.int().positive() })).max(30),
});
const documents = listing.extend({
  documents: z.array(z.strictObject({ path, title: text(160).min(1), summary: text(100) })).max(30),
});
const reading = z.strictObject({
  revision,
  hits: z
    .array(
      z.strictObject({
        kind: z.literal('project'),
        path,
        title: z.string(),
        locator: z.string().min(1),
        url: z.url(),
        text: text(1200).min(1),
      }),
    )
    .max(4),
});

type Target = { path: string; source: NoteScope; revision: string };

function validLocation(target: Target, locator: string, link: string) {
  const url = new URL(link);
  if (
    url.origin !== 'https://github.com' ||
    url.username ||
    url.password ||
    url.search ||
    !/^\/[^/]+\/[^/]+\/blob\//u.test(url.pathname) ||
    decodeURIComponent(url.pathname.split('/').slice(3).join('/')) !==
      'blob/' + target.revision + '/' + target.path
  )
    return false;
  if (target.path.endsWith('-蓝图.html')) return locator.startsWith('/') && !url.hash;
  const range = /^L([1-9]\d*)-L([1-9]\d*)$/u.exec(locator);
  return range !== null && Number(range[2]) >= Number(range[1]) && url.hash === '#' + locator;
}

function ensure(valid: boolean) {
  if (!valid) throw new Error('知识库目录或资料范围已变化。');
}

function pageInfo(total: number, offset: number, ids: string[]) {
  ensure(ids.length === Math.min(30, Math.max(0, total - offset)) && new Set(ids).size === ids.length);
  const next = offset + ids.length;
  return { status: ids.length ? 'ok' : 'empty', total, nextOffset: next < total ? next : undefined };
}

// A directory reference can only list its direct children. Document references
// bind both the exact indexed path and its revision for the lifetime of one turn.
export function noteBrowser(
  browse: BrowseNotes | undefined,
  scope: CompanionSources,
  signal: AbortSignal,
  depend: (source: NoteScope) => void,
) {
  if (!browse || !hasNotes(scope)) return;
  const refs = new Map<string, Target>();
  const privateFields = new Set<string>();
  const register = (kind: 'f' | 'd', target: Target) => {
    const ref = kind + crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    refs.set(ref, target);
    privateFields.add(ref);
    return ref;
  };
  const denied = { status: 'denied' };
  const invalid = { status: 'invalid' };
  function permitted(ref: string, kind: 'f' | 'd') {
    const entry = refs.get(ref);
    return ref.startsWith(kind) && entry && scope[entry.source] ? entry : undefined;
  }
  return {
    privateFields,
    canRead: () => [...refs.keys()].some((key) => key.startsWith('d')),
    async list(ref?: string, query = '', offset = 0, namesOnly = false) {
      signal.throwIfAborted();
      if (!ref) {
        const data = folders.parse(await browse({ op: 'folders', query, offset }, scope, signal));
        const info = pageInfo(
          data.total,
          offset,
          data.folders.map((row) => row.folder),
        );
        const entries = [];
        for (const { folder, count } of data.folders) {
          const source = noteFolderScope(folder);
          if (!source || !scope[source]) return denied;
          const [root, ...segments] = folder.split('/');
          for (const segment of segments) privateFields.add(segment);
          entries.push({ source, folder, count, name: [roots.get(root), ...segments].join(' · ') });
        }
        // A filtered count can reveal information even on an empty page.
        for (const key of ['daily', 'inbox', 'viewpoints', 'work'] as const) {
          if (scope[key]) depend(key);
        }
        return {
          ...info,
          folders: entries.map(({ folder, source, name, count }) => ({
            source,
            name,
            count,
            ref: register('f', { source, path: folder, revision: data.revision }),
          })),
        };
      }
      const target = permitted(ref, 'f');
      if (!target) return invalid;
      const data = documents.parse(
        await browse(
          {
            op: namesOnly ? 'names' : 'documents',
            folder: target.path,
            revision: target.revision,
            query,
            offset,
          },
          scope,
          signal,
        ),
      );
      ensure(data.revision === target.revision);
      const info = pageInfo(
        data.total,
        offset,
        data.documents.map((doc) => doc.path),
      );
      if (
        data.documents.some(
          (doc) =>
            doc.path.slice(0, doc.path.lastIndexOf('/')) !== target.path ||
            noteScope(doc.path) !== target.source,
        )
      )
        return denied;
      if (namesOnly) {
        return {
          ...info,
          documents: data.documents.map((doc) => {
            const title = doc.path
              .slice(target.path.length + 1)
              .replace(/\.(?:md|html)$/u, '')
              .slice(0, 160);
            privateFields.add(title);
            return { title };
          }),
        };
      }
      for (const doc of data.documents) {
        privateFields.add(doc.title);
        privateFields.add(doc.summary);
      }
      return {
        ...info,
        documents: data.documents.map(({ path, title, summary }) => ({
          title,
          summary,
          ref: register('d', { ...target, path }),
        })),
      };
    },
    async read(ref: string, query: string) {
      const target = permitted(ref, 'd');
      if (!target) return invalid;
      signal.throwIfAborted();
      const data = reading.parse(
        await browse({ op: 'read', path: target.path, revision: target.revision, query }, scope, signal),
      );
      ensure(data.revision === target.revision);
      for (const hit of data.hits) {
        ensure(
          hit.path === target.path &&
            noteScope(hit.path) === target.source &&
            validLocation(target, hit.locator, hit.url),
        );
        privateFields.add(hit.title);
        privateFields.add(hit.text);
      }
      return { hits: data.hits };
    },
  };
}
