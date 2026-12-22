import { z } from 'zod';
import type { Source } from '../domain/reading.ts';
import ReadingRAG from '../../shared/reading-rag.cjs';

export const errors = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  index_stale: 409,
  too_large: 413,
  rate_limited: 429,
  busy: 429,
  cancelled: 499,
  unavailable: 503,
  model_unavailable: 503,
  timeout: 504,
};

export class RagError extends Error {
  readonly code: keyof typeof errors;
  constructor(code: keyof typeof errors) {
    super(code);
    this.code = code;
  }
}

export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const projectName = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^./\\\p{Cc}][^/\\\p{Cc}]*$/u)
  .refine((s) => s === s.trim());
const distinct = (a: string[]) => new Set(a).size === a.length;
export const device = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/),
  tokenHash: digest,
  personal: z.literal(true).optional(),
  documents: z.array(digest).max(2048).refine(distinct),
  projects: z.array(projectName).max(256).refine(distinct),
});
export type Device = z.infer<typeof device>;

const requestId = z.uuid();
export const cancellation = z.strictObject({ requestId });
export const reading = z.strictObject({
  requestId,
  id: digest,
  version: z.union([digest, z.string().regex(/^[a-f0-9]{40}$/)]),
});
export const search = z
  .strictObject({
    requestId,
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine((s) => !/[\p{Cs}\p{Cc}]/u.test(s.replace(/[\t\n\r]/gu, ''))),
    scope: z.enum(['selection', 'current', 'shelf', 'other', 'projects', 'all']),
    currentDocument: digest.optional(),
    documents: z.array(digest).min(1).max(128).refine(distinct).optional(),
    projects: z.array(projectName).min(1).max(64).refine(distinct).optional(),
    exclude: z.array(digest).max(128).refine(distinct).default([]),
    mode: z.enum(['keyword', 'semantic', 'hybrid', 'deep']).default('hybrid'),
    limit: z.number().int().min(1).max(7).default(7),
  })
  .refine(
    (s) =>
      ((s.scope !== 'current' && s.scope !== 'other') || !!s.currentDocument) &&
      (!s.projects || s.scope === 'projects' || s.scope === 'all') &&
      (!s.documents || s.scope !== 'projects') &&
      (s.scope !== 'current' || !s.documents || s.documents.every((id) => id === s.currentDocument)),
  );
export type Search = z.infer<typeof search>;
export type Book = { id: string; title: string; kind: 'txt' | 'web' | 'pdf' | 'epub'; rag: string };
export type Evidence = Source & { id: string; version: string; indexVersion: string; method: string };
export type Permission = (source: 'current' | 'shelf' | 'work') => boolean;

// Limit even local metadata reads to the relevant devices and documents.
// A discussion stays bound to its current book. Standalone searches need no anchor.
export function scopedGrant(grant: Device, input: Search, allowed: Permission): Device {
  if (input.scope === 'selection' || ReadingRAG.scope(input.query) === 'selection')
    throw new RagError('forbidden');
  const documents = grant.documents.filter(
    (id) =>
      id === input.currentDocument ||
      (input.scope !== 'current' &&
        input.scope !== 'projects' &&
        allowed('shelf') &&
        (!input.documents || input.documents.includes(id)) &&
        !input.exclude.includes(id)),
  );
  return { ...grant, documents };
}

// The server independently intersects client intent with the live grant. Missing
// explicit IDs cannot silently turn into a search across all remaining sources.
export function restrict(input: Search, books: Book[], projects: string[], allowed: Permission) {
  const { scope, query, currentDocument, exclude } = input;
  const ids = new Set(books.map((b) => b.id));
  if (
    scope === 'selection' ||
    ReadingRAG.scope(query) === 'selection' ||
    (currentDocument && !ids.has(currentDocument)) ||
    input.documents?.some((id) => !ids.has(id)) ||
    input.projects?.some((name) => !projects.includes(name))
  ) {
    throw new RagError('forbidden');
  }
  const readBooks = scope !== 'projects';
  const readProjects = scope === 'projects' || scope === 'all';
  const candidates = books.filter(
    ({ id }) =>
      (id === currentDocument ? allowed('current') : allowed('shelf')) &&
      (scope !== 'current' || id === currentDocument) &&
      (scope !== 'other' || id !== currentDocument) &&
      (!input.documents || input.documents.includes(id)) &&
      !exclude.includes(id),
  );
  if (
    (readBooks && !allowed('current') && !allowed('shelf')) ||
    (scope === 'current' && (!allowed('current') || !candidates.length)) ||
    (scope === 'other' && !allowed('shelf')) ||
    (readProjects && !allowed('work'))
  )
    throw new RagError('forbidden');
  const selected = readBooks ? ReadingRAG.filterBooks(query, candidates, scope) : [];
  const names = readProjects ? ReadingRAG.filterProjects(query, input.projects ?? projects) : [];
  if ((readProjects && !names.length) || (readBooks && !books.length)) throw new RagError('forbidden');
  return { books: selected, projects: names };
}
