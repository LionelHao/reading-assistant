import '../observability/bootstrap.ts';
import { BaseRetriever } from '@langchain/core/retrievers';
import { Document, type DocumentInterface } from '@langchain/core/documents';
import { RunnableLambda } from '@langchain/core/runnables';
import type { Group, Query, Scope, Shelf, Source } from '../../domain/reading.ts';
import { searchDiscussionBook } from '../../domain/books.ts';
import { allowedNote, hasNotes } from '../../domain/companion-context.ts';
import { automaticSources } from '../graphs/intent-policy.ts';
import type { DiscussionRun, PortableRequest } from '../graphs/ports.ts';
import { traceData } from '../observability/runtime.ts';

type Location = Omit<Source, 'text'>;
export function toDocument({ text, ...metadata }: Source) {
  return new Document<Location>({ pageContent: text, metadata });
}
export function fromDocument({ pageContent, metadata }: DocumentInterface<Location>): Source {
  return { ...metadata, text: pageContent };
}

// Local documents retain navigation context. Remote documents use a separate projection:
// adjacent text, source URLs and filesystem paths are never retrieval metadata.
function locationLabel(value?: string) {
  return value && !/^\s*(?:[~\\/]|[a-z][\w+.-]*:[\\/]|file:|\.\.(?:\/|$))/iu.test(value) ? value : undefined;
}

export function traceLocation(source: Source) {
  const { kind, page, start, end, sourceStart, sourceEnd, path } = source;
  return {
    kind,
    document: locationLabel(source.document),
    title: locationLabel(source.title),
    page,
    start,
    end,
    sourceStart,
    sourceEnd,
    path:
      kind === 'project' && path?.startsWith('10-Projects/') && !/(?:\\|\/\.\.\/)/u.test(path)
        ? path
        : undefined,
    locator: locationLabel(source.locator),
    sectionPath: locationLabel(source.sectionPath),
    number: 'number' in source && Number.isSafeInteger(source.number) ? source.number : undefined,
  };
}

function traceDocument(source: Source) {
  return { type: 'Document', page_content: source.text, metadata: traceLocation(source) };
}

function traceDocuments(sources: Source[]) {
  traceData(() => ({ outputs: { documents: sources.map(traceDocument) } }));
}

/** A retriever instance is bound to one authorized source, not an LLM-supplied path. */
export class ReadingRetriever extends BaseRetriever<Location> {
  lc_namespace = ['reading', 'retrievers'];
  private readonly search: (query: string) => Promise<Source[]>;
  constructor(search: (query: string) => Promise<Source[]>) {
    super();
    this.search = search;
  }
  async _getRelevantDocuments(query: string) {
    return (await this.search(query)).map(toDocument);
  }
}

async function retrieve(
  run: DiscussionRun,
  scope: string,
  query: string,
  search: (question: string) => Promise<Source[]>,
  hybrid = false,
) {
  const { signal, tracing } = run;
  signal.throwIfAborted();
  return tracing.stage(
    'reading.retrieval',
    { scope, ...(hybrid && { engine: 'hybrid', phase: 'initial' }) },
    async (span) => {
      traceData(() => ({ inputs: { query } }));
      const docs = await new ReadingRetriever(search).invoke(query, { signal, runName: scope });
      signal.throwIfAborted();
      span?.setAttribute('candidateCount', docs.length);
      const hits = docs.map(fromDocument);
      traceDocuments(hits);
      return hits;
    },
  );
}

export function currentDocument(run: DiscussionRun, question = run.turn.question) {
  return retrieve(run, 'current_document', question, (query) =>
    run.shelf.search(query, { only: run.item.id, limit: 2, signal: run.signal }),
  );
}
export function namedBook(
  run: DiscussionRun,
  book: DiscussionRun['item'],
  previous?: string,
  question = run.turn.question,
) {
  // The domain resolves follow-ups and may issue a second, distinct table-of-contents query.
  const shelf: Shelf = {
    search: (query, options) => retrieve(run, 'named_book', query, (q) => run.shelf.search(q, options)),
    searchBook: (id, queries, signal) =>
      groupedRetrieval(run, 'named_book', queries, 'initial', (input) =>
        run.shelf.searchBook(id, input, signal),
      ),
    bookHeadings: (id, query) => run.shelf.bookHeadings(id, query),
  };
  return searchDiscussionBook(shelf, book, question, previous, run.signal);
}
export function shelfEvidence(
  run: DiscussionRun,
  documents: string[] | undefined,
  excludeOrigin: boolean,
  question = run.turn.question,
) {
  const sources = automaticSources(run);
  if (sources?.shelf === false)
    documents = sources.current && (!documents || documents.includes(run.item.id)) ? [run.item.id] : [];
  if (sources?.current === false) excludeOrigin = true;
  const allowed = documents ? new Set(documents) : undefined;
  if (excludeOrigin) allowed?.delete(run.item.id);
  return retrieve(
    run,
    excludeOrigin ? 'other' : 'shelf',
    question,
    async (query) => {
      if ((allowed && !allowed.size) || (!allowed && run.portable?.allowsDocument)) return [];
      const hits = await run.shelf.search(query, {
        ...(allowed && { allowedDocuments: [...allowed] }),
        ...(excludeOrigin && { exclude: run.item.id }),
        perDocumentLimit: 3,
        distinctPages: true,
        limit: 7,
        signal: run.signal,
      });
      // Apply the same guard at the projection boundary, even for a misbehaving adapter.
      return hits.filter(
        (hit) =>
          hit.kind === 'library' &&
          hit.document !== undefined &&
          (!allowed || allowed.has(hit.document)) &&
          (!excludeOrigin || hit.document !== run.item.id),
      );
    },
    true,
  );
}

export function otherBooks(run: DiscussionRun, query: string) {
  return retrieve(run, 'shelf', query, (q) =>
    run.shelf.search(q, { exclude: run.item.id, limit: 4, signal: run.signal }),
  );
}

export function projectNotes(
  run: DiscussionRun,
  query: string,
  project?: string,
  overview?: boolean,
  inventory = false,
) {
  const { signal, tracing, projects, turn } = run;
  signal.throwIfAborted();
  const sources = automaticSources(run);
  if (sources && !hasNotes(sources))
    return Promise.resolve({ hits: [], note: undefined, projectCount: undefined });
  return tracing.stage('reading.retrieval', { scope: 'projects', phase: 'tool' }, async (span) => {
    traceData(() => ({ inputs: { query, project, overview } }));
    const retrieve = RunnableLambda.from(async (q: string) => {
      const result = await projects.search(
        q,
        project,
        overview,
        signal,
        run.retrievalPlan?.localQuestion ?? turn.question,
        sources,
        inventory,
      );
      // An explicit vault search may span work folders. Neither a per-turn transcript
      // nor a second copy of an approved discussion grants cross-session consent.
      const hits = result.hits.filter((hit) => {
        if (inventory && !/^10-Projects\/[^/]+\/(?!观点\/|讨论\/)/u.test(hit.path ?? '')) return false;
        if (sources && !allowedNote(hit, sources)) return false;
        if (!run.companions) return true;
        return !/^(?:20-Areas\/阅读\/书籍\/[^/]+|10-Projects\/[^/]+)\/讨论\//u.test(hit.path ?? '');
      });
      return { hits: hits.map(toDocument), note: result.note, projectCount: result.projectCount };
    });
    const result = await retrieve.invoke(query, { signal, runName: 'project_notes' });
    signal.throwIfAborted();
    span?.setAttribute('candidateCount', result.hits.length);
    const hits = result.hits.map(fromDocument);
    traceDocuments(hits);
    return { hits, note: result.note, projectCount: result.projectCount };
  });
}

// Group confidence, hints and even empty groups must survive the Retriever boundary.
export function searchBook(run: DiscussionRun, queries: Query[], phase: string) {
  const { item, signal, shelf, chapterStudy, useChapterNotes } = run;
  const notes = useChapterNotes && chapterStudy ? () => chapterStudy.ready(item.id) : [];
  return groupedRetrieval(run, 'current_book', queries, phase, (input) =>
    shelf.searchBook(item.id, input, signal, { notes }),
  );
}

function groupedRetrieval(
  run: DiscussionRun,
  scope: string,
  queries: Query[],
  phase: string,
  search: (input: Query[]) => Promise<Group[]>,
) {
  const { signal, tracing } = run;
  signal.throwIfAborted();
  return tracing.stage('reading.retrieval', { scope, phase, queryCount: queries.length }, async (span) => {
    traceData(() => ({
      inputs: {
        query: queries.map(({ query }) => query).join('\n'),
        queries: queries.map(({ query, sectionHint }) => ({ query, sectionHint })),
      },
    }));
    const retrieve = RunnableLambda.from(async (input: Query[]) => {
      const groups = await search(input);
      return groups.map(({ sources, ...group }) => ({ ...group, documents: sources.map(toDocument) }));
    });
    const groups = await retrieve.invoke(queries, { signal, runName: 'book_groups' });
    signal.throwIfAborted();
    span?.setAttributes({
      candidateCount: groups.reduce((total, g) => total + g.documents.length, 0),
      emptyGroupCount: groups.filter((g) => !g.documents.length).length,
      weakGroupCount: groups.filter((g) => g.confident === false).length,
    });
    const hits = groups.map(({ documents, ...group }) => ({
      ...group,
      sources: documents.map(fromDocument),
    }));
    traceData(() => ({
      outputs: {
        documents: hits.flatMap(({ sources }) => sources.map(traceDocument)),
        groups: hits.map(({ query, confident, suggestedChapter, sources }) => ({
          query,
          confident,
          suggestedChapter,
          documentCount: sources.length,
        })),
      },
    }));
    return hits;
  });
}

export function bookOverview(run: DiscussionRun) {
  const { chapterStudy, item, useChapterNotes, tracing, turn } = run;
  if (!chapterStudy) return undefined;
  return tracing.stage('reading.retrieval', { scope: 'current_book', phase: 'initial' }, async (span) => {
    traceData(() => ({ inputs: { query: turn.question, overview: true } }));
    const body = (await run.loadBody?.()) ?? run.body;
    run.signal.throwIfAborted();
    const chapters = chapterStudy.overview(item.id, body.pages ?? [], useChapterNotes);
    span?.setAttributes({
      chapterCount: chapters.length,
      candidateCount: chapters.reduce((sum, chapter) => sum + chapter.sources.length, 0),
    });
    traceData(() => ({
      outputs: {
        documents: chapters.flatMap(({ sources }) => sources.map(traceDocument)),
        groups: chapters.map(({ title, page, ready, sources }) => ({
          title: locationLabel(title),
          page,
          ready,
          documentCount: sources.length,
        })),
      },
    }));
    return chapters;
  });
}

export function bookHeadings(run: DiscussionRun) {
  const { item, shelf, tracing, turn } = run;
  return tracing.stage('reading.retrieval', { scope: 'current_book', phase: 'initial' }, async (span) => {
    traceData(() => ({ inputs: { query: turn.question, headings: true } }));
    const headings = shelf.bookHeadings(item.id, turn.question);
    if (Array.isArray(headings)) span?.setAttribute('candidateCount', headings.length);
    traceData(() => {
      const titles = Array.isArray(headings)
        ? headings.filter(
            (title): title is string => typeof title === 'string' && Boolean(locationLabel(title)),
          )
        : [];
      return {
        outputs: {
          documents: titles.map((text) =>
            traceDocument({ kind: 'library', title: item.title, document: item.id, text }),
          ),
        },
      };
    });
    return headings;
  });
}

export function portableContext(run: DiscussionRun, scope: Scope, includeHistory: boolean) {
  const { portable, signal, tracing, turn, item, anchor, history } = run;
  if (!portable) throw new Error('缺少跨端检索组件。');
  signal.throwIfAborted();
  return tracing.stage('reading.retrieval', { scope, engine: 'portable' }, async (span) => {
    const queries = run.retrievalPlan?.queries.map(({ aspect, localQuery }) => ({ aspect, localQuery }));
    traceData(() => ({ inputs: { query: queries?.map((q) => q.localQuery).join('\n') ?? turn.question } }));
    const retrieve = RunnableLambda.from((input: PortableRequest) => portable.prepare(input, signal));
    const context = await retrieve.invoke(
      {
        question: turn.question,
        document: item.id,
        title: queries && scope === 'projects' ? '' : item.title,
        anchor:
          queries && scope === 'projects'
            ? { text: '', page: null }
            : scope === 'selection'
              ? {
                  scope: anchor.scope,
                  text: anchor.text,
                  page: anchor.page,
                  ...(anchor.pdfRanges && { pdfRanges: anchor.pdfRanges }),
                  start: anchor.start,
                  end: anchor.end,
                  sourceStart: anchor.sourceStart,
                  pilotCitation: anchor.pilotCitation,
                }
              : anchor,
        ...(queries && { retrieval: { scope, queries } }),
        history: includeHistory ? history.filter((t) => t.state === 'complete') : [],
      },
      { signal, runName: 'portable' },
    );
    signal.throwIfAborted();
    const countSources = (matches: Source[]) => ({
      shelfMatches:
        scope === 'selection' || scope === 'projects'
          ? null
          : matches.filter((s) => s.kind === 'library').length,
      projectMatches:
        scope === 'projects' || scope === 'all' ? matches.filter((s) => s.kind === 'project').length : null,
      ...(scope === 'current' && { shelfScope: 'current' as const }),
    });
    const counts = countSources(context.sources);
    span?.setAttributes({
      candidateCount: context.sources.length,
      ...(counts.shelfMatches !== null && { shelfMatches: counts.shelfMatches }),
      ...(counts.projectMatches !== null && { projectMatches: counts.projectMatches }),
    });
    traceDocuments(context.sources);
    turn.sources = context.sources;
    turn.lookups =
      context.aspectEvidence && queries
        ? context.aspectEvidence.map((group, i) => {
            const numbers = new Set(group.sources);
            const matches = context.sources.filter((s) => numbers.has(s.number));
            return {
              query: queries[i].localQuery,
              ...countSources(matches),
            };
          })
        : [{ query: turn.question, ...counts }];
    return context;
  });
}
