import type { Source, Group } from '../domain/reading.ts';
import {
  RagError,
  restrict,
  scopedGrant,
  type Device,
  type Search,
  type Book,
  type Evidence,
  type Permission,
} from './personal-rag.ts';

type Snapshot = { id: string; version: string; complete: boolean };
type Shelf = {
  snapshot(ids: string[]): Snapshot[];
  vectorState(ids: string[], signal: AbortSignal): Promise<boolean>;
  search(
    query: string,
    options: {
      mode: Search['mode'];
      signal: AbortSignal;
      allowedDocuments: string[];
      only?: string;
      limit: number;
      perDocumentLimit: number;
      distinctPages: true;
    },
  ): Promise<Source[]>;
  searchBook(
    id: string,
    queries: { query: string }[],
    signal: AbortSignal,
    options: { mode: Search['mode'] },
  ): Promise<Group[]>;
  close(): void;
};
type Revision = { revision: string; updatedAt: string; projects: string[] };
type Ports = {
  openShelf: (onStage: (stage: string, state: string) => void, cache: Map<string, Float32Array>) => Shelf;
  indexedAt: () => Promise<string>;
  hasReranker: () => boolean;
  hash: (text: string) => string;
  access: (query: string) => Permission;
  rank: (shelf: Source[], notes: Source[]) => Source[];
  inspect: (names: string[], signal: AbortSignal) => Promise<Revision>;
  search: (
    names: string[],
    query: string,
    mode: Search['mode'],
    signal: AbortSignal,
  ) => Promise<Revision & { hits: Source[]; degraded: string[] }>;
  load: (grant: Device) => Promise<{ books: Book[]; projects?: string }>;
  locate: (book: Book, hits: Source[]) => Promise<void>;
  verifyProjects: (
    digest: string | undefined,
    revision: string,
    names: string[],
    hits: Source[],
  ) => Promise<void>;
};

function unchanged(ok: boolean) {
  if (!ok) throw new RagError('index_stale');
}
function latest(a?: string, b?: string) {
  if (!a) return b ?? null;
  return b && Date.parse(b) > Date.parse(a) ? b : a;
}
function method(mode: Search['mode'], vector: boolean, rerank: boolean) {
  if (rerank) return vector ? 'deep' : 'keyword+rerank';
  if (mode === 'keyword' || !vector) return 'keyword';
  return mode === 'semantic' ? 'semantic' : 'hybrid';
}

export function createRetrieval(ports: Ports) {
  // Keep only disclosed evidence, never a session, complete query or model input.
  const issued = new Map<string, { expires: number; digest: string; hit: Evidence }>();
  const caches = new Map<string, { expires: number; values: Map<string, Float32Array> }>();
  const owner = (grant: Device) =>
    ports.hash(JSON.stringify(grant.personal ? { personal: grant.tokenHash } : grant));
  function purge() {
    const now = Date.now();
    for (const [key, item] of issued) if (item.expires <= now) issued.delete(key);
    for (const [key, item] of caches) if (item.expires <= now) caches.delete(key);
  }
  const timer = setInterval(purge, 30_000);
  timer.unref();
  function cache(grant: Device) {
    purge();
    const key = owner(grant);
    const existing = caches.get(key);
    if (existing) return existing.values;
    const values = new Map<string, Float32Array>();
    if (caches.size < 16) caches.set(key, { expires: Date.now() + 60_000, values });
    return values;
  }
  async function describe(grant: Device, signal: AbortSignal) {
    const { books, projects } = await ports.load(grant);
    const capabilities: string[] = [];
    let indexedAt: string | null = null;
    let state = 'ready';
    if (books.length) {
      const shelf = ports.openShelf(() => {}, cache(grant));
      try {
        const active = shelf.snapshot(books.map((b) => b.id)).filter((s) => s.complete);
        if (active.length !== books.length) state = 'stale';
        if (active.length) {
          capabilities.push('keyword');
          if (
            await shelf.vectorState(
              active.map((s) => s.id),
              signal,
            )
          ) {
            capabilities.push('semantic', 'hybrid');
            if (ports.hasReranker()) capabilities.push('deep');
          }
          indexedAt = await ports.indexedAt();
        }
      } finally {
        shelf.close();
      }
    }
    let names: string[] = [];
    if (projects && grant.projects.length) {
      const inspected = await ports.inspect(grant.projects, signal);
      await ports.verifyProjects(projects, inspected.revision, inspected.projects, []);
      names = inspected.projects;
      if (names.length) {
        capabilities.push('projects');
        indexedAt = latest(indexedAt ?? undefined, inspected.updatedAt);
      }
    }
    signal.throwIfAborted();
    if (!capabilities.length) state = 'unavailable';
    const current = await ports.load(grant);
    unchanged(current.projects === projects && JSON.stringify(current.books) === JSON.stringify(books));
    return {
      capabilities,
      indexedAt,
      state,
      books: books.map(({ id, title, kind }) => ({ id, title, kind })),
      projects: names,
    };
  }

  async function lookup(grant: Device, input: Search, signal: AbortSignal) {
    const allowed = ports.access(input.query);
    const scope = scopedGrant(grant, input, allowed);
    const catalog = await ports.load(scope);
    const target = restrict(input, catalog.books, catalog.projects ? grant.projects : [], allowed);
    const ids = target.books.map((b) => b.id);
    const degraded = new Set<string>();
    const stages = new Map<string, string>();
    const shelf = ids.length
      ? ports.openShelf((stage, state) => stages.set(stage, state), cache(grant))
      : undefined;
    const { query, mode } = input;
    try {
      signal.throwIfAborted();
      const before = shelf?.snapshot(ids) ?? [];
      const active = before.filter((s) => s.complete).map((s) => s.id);
      if (active.length !== ids.length) {
        if (input.documents || input.scope === 'current' || !active.length) throw new RagError('index_stale');
        degraded.add('index_stale');
      }
      let books: Source[] = [];
      let indexedAt: string | undefined;
      if (shelf && active.length) {
        const only =
          input.scope === 'current' ||
          input.documents?.length === 1 ||
          (active.length === 1 && query.includes('《'))
            ? active[0]
            : undefined;
        const pdf = only && target.books.some((b) => b.id === only && b.kind === 'pdf');
        books = pdf
          ? (await shelf.searchBook(only, [{ query }], signal, { mode })).flatMap((g) => g.sources)
          : await shelf.search(query, {
              mode,
              signal,
              only,
              allowedDocuments: active,
              limit: 7,
              perDocumentLimit: only ? 7 : 3,
              distinctPages: true,
            });
        signal.throwIfAborted();
        indexedAt = await ports.indexedAt();
        if (mode !== 'keyword' && stages.get('embedding') !== 'ok') degraded.add('model_unavailable');
        if (mode === 'deep' && !['ok', 'skipped'].includes(stages.get('rerank') ?? ''))
          degraded.add('reranker_unavailable');
        if (books.some((s) => s.kind !== 'library' || !s.document || !active.includes(s.document)))
          throw new RagError('forbidden');
      }
      let notes: Source[] = [];
      let revision: string | undefined;
      let projectMethod = 'keyword';
      if (target.projects.length) {
        const checked = await ports.inspect(target.projects, signal);
        if (checked.projects.length !== target.projects.length) throw new RagError('index_stale');
        await ports.verifyProjects(catalog.projects, checked.revision, target.projects, []);
        signal.throwIfAborted();
        const found = await ports.search(target.projects, query, mode, signal);
        unchanged(found.revision === checked.revision);
        notes = found.hits;
        revision = found.revision;
        for (const reason of found.degraded) degraded.add(reason);
        projectMethod = method(mode, !found.degraded.length, false);
        indexedAt = latest(indexedAt, found.updatedAt) ?? undefined;
      }
      if (mode === 'semantic' && degraded.has('model_unavailable')) throw new RagError('model_unavailable');
      const chosen = ports.rank(books, notes).slice(0, input.limit);
      for (const book of target.books) {
        const hits = chosen.filter((s) => s.document === book.id);
        if (hits.length) await ports.locate(book, hits);
      }
      if (revision) {
        await ports.verifyProjects(catalog.projects, revision, target.projects, notes);
        unchanged((await ports.inspect(target.projects, signal)).revision === revision);
      }
      const final = await ports.load(scope);
      if (
        target.books.some((b) => !final.books.some((f) => b.id === f.id && b.rag === f.rag)) ||
        (revision && catalog.projects !== final.projects) ||
        (input.currentDocument && !final.books.some((b) => b.id === input.currentDocument))
      )
        throw new RagError('forbidden');
      unchanged(!shelf || JSON.stringify(shelf.snapshot(ids)) === JSON.stringify(before));
      signal.throwIfAborted();
      const evidence = chosen.map((source) => {
        const project = source.kind === 'project';
        const version = project ? revision : source.document;
        const indexVersion = project ? revision : before.find((row) => row.id === source.document)?.version;
        const digest = project ? catalog.projects : target.books.find((b) => b.id === source.document)?.rag;
        if (!digest || !version || !indexVersion) throw new RagError('index_stale');
        const id = ports.hash(JSON.stringify([digest, version, indexVersion, source]));
        const hit = {
          ...source,
          id,
          version,
          indexVersion,
          method: project
            ? projectMethod
            : method(mode, stages.get('embedding') === 'ok', stages.get('rerank') === 'ok'),
        };
        issued.set(owner(grant) + id, { expires: Date.now() + 300_000, digest, hit });
        if (issued.size > 256) issued.delete(issued.keys().next().value ?? '');
        return hit;
      });
      return { evidence, degraded: [...degraded], indexedAt: indexedAt ?? null };
    } finally {
      shelf?.close();
    }
  }

  async function read(grant: Device, id: string, version: string, signal: AbortSignal) {
    purge();
    const record = issued.get(owner(grant) + id);
    if (!record) throw new RagError('not_found');
    const { hit, digest } = record;
    unchanged(hit.version === version);
    const scope = { ...grant, documents: grant.documents.filter((key) => key === hit.document) };
    const catalog = await ports.load(scope);
    if (hit.kind === 'library') {
      const book = catalog.books.find((b) => b.id === hit.document);
      if (!book) throw new RagError('forbidden');
      unchanged(book.rag === digest);
      await ports.locate(book, [{ ...hit }]);
      const shelf = ports.openShelf(() => {}, cache(grant));
      try {
        const [now] = shelf.snapshot([book.id]);
        unchanged(now.complete && now.version === hit.indexVersion);
      } finally {
        shelf.close();
      }
    } else {
      const project = hit.path?.split('/')[1];
      if (!project || !grant.projects.includes(project)) throw new RagError('forbidden');
      unchanged(catalog.projects === digest);
      await ports.verifyProjects(catalog.projects, version, [project], [hit]);
      const now = await ports.inspect([project], signal);
      unchanged(now.revision === version && now.projects.includes(project));
    }
    const final = await ports.load(scope);
    unchanged(
      hit.kind === 'library'
        ? final.books.some((b) => b.id === hit.document && b.rag === digest)
        : final.projects === digest,
    );
    signal.throwIfAborted();
    return hit;
  }
  return {
    describe,
    lookup,
    read,
    close() {
      clearInterval(timer);
      issued.clear();
      caches.clear();
    },
  };
}
