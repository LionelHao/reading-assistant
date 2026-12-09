import '../observability/bootstrap.ts';
import { BaseRetriever } from '@langchain/core/retrievers';
import { Document, type DocumentInterface } from '@langchain/core/documents';
import { RunnableLambda } from '@langchain/core/runnables';
import type { Group, Query, Shelf, Source } from '../../domain/reading.ts';
import { searchDiscussionBook } from '../../domain/books.ts';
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
) {
  const { signal, tracing } = run;
  signal.throwIfAborted();
  return tracing.stage('reading.retrieval', { scope }, async (span) => {
    traceData(() => ({ inputs: { query } }));
    const docs = await new ReadingRetriever(search).invoke(query, { signal, runName: scope });
    signal.throwIfAborted();
    span?.setAttribute('candidateCount', docs.length);
    const hits = docs.map(fromDocument);
    traceDocuments(hits);
    return hits;
  });
}

export function currentDocument(run: DiscussionRun) {
  return retrieve(run, 'current_document', run.turn.question, (query) =>
    run.shelf.search(query, { only: run.item.id, limit: 2, signal: run.signal, semantic: false }),
  );
}
export function namedBook(run: DiscussionRun, book: DiscussionRun['item'], previous?: string) {
  // The domain resolves follow-ups and may issue a second, distinct table-of-contents query.
  const shelf: Shelf = {
    search: (query, options) => retrieve(run, 'named_book', query, (q) => run.shelf.search(q, options)),
    searchBook: (id, queries, signal) =>
      groupedRetrieval(run, 'named_book', queries, 'initial', (input) =>
        run.shelf.searchBook(id, input, signal),
      ),
    bookHeadings: (id, query) => run.shelf.bookHeadings(id, query),
  };
  return searchDiscussionBook(shelf, book, run.turn.question, previous, run.signal);
}
export function otherBooks(run: DiscussionRun, query: string) {
  return retrieve(run, 'shelf', query, (q) =>
    run.shelf.search(q, { exclude: run.item.id, limit: 4, signal: run.signal }),
  );
}

export function projectNotes(run: DiscussionRun, query: string, project?: string, overview?: boolean) {
  const { signal, tracing, projects, turn } = run;
  signal.throwIfAborted();
  return tracing.stage('reading.retrieval', { scope: 'projects', phase: 'tool' }, async (span) => {
    traceData(() => ({ inputs: { query, project, overview } }));
    const retrieve = RunnableLambda.from(async (q: string) => {
      const result = await projects.search(q, project, overview, signal, turn.question);
      return { hits: result.hits.map(toDocument), note: result.note };
    });
    const result = await retrieve.invoke(query, { signal, runName: 'project_notes' });
    signal.throwIfAborted();
    span?.setAttribute('candidateCount', result.hits.length);
    const hits = result.hits.map(fromDocument);
    traceDocuments(hits);
    return { hits, note: result.note };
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
  const { chapterStudy, item, body, useChapterNotes, tracing, turn } = run;
  if (!chapterStudy) return undefined;
  return tracing.stage('reading.retrieval', { scope: 'current_book', phase: 'initial' }, async (span) => {
    traceData(() => ({ inputs: { query: turn.question, overview: true } }));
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

export function portableContext(run: DiscussionRun, scope: string, includeHistory: boolean) {
  const { portable, signal, tracing, turn, item, anchor, history } = run;
  if (!portable) throw new Error('缺少跨端检索组件。');
  signal.throwIfAborted();
  return tracing.stage('reading.retrieval', { scope, engine: 'portable' }, async (span) => {
    traceData(() => ({ inputs: { query: turn.question } }));
    const retrieve = RunnableLambda.from((input: PortableRequest) => portable.prepare(input, signal));
    const context = await retrieve.invoke(
      {
        question: turn.question,
        document: item.id,
        title: item.title,
        anchor,
        history: includeHistory ? history.filter((t) => t.state === 'complete') : [],
      },
      { signal, runName: 'portable' },
    );
    signal.throwIfAborted();
    const counts = {
      shelfMatches: context.sources.filter((s) => s.kind === 'library').length,
      projectMatches: context.sources.filter((s) => s.kind === 'project').length,
    };
    span?.setAttributes({ ...counts, candidateCount: context.sources.length });
    traceDocuments(context.sources);
    turn.sources = context.sources;
    turn.lookups = [{ query: turn.question, ...counts }];
    return context.messages;
  });
}
