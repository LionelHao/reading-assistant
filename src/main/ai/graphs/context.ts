import { resolveDiscussionBooks } from '../../domain/books.ts';
import type { Chapter, Query, RetrievalPlan, Source } from '../../domain/reading.ts';
import {
  addSources,
  isBookOverview,
  nearAnchor,
  recordBookLookups,
  serializeEvidence,
} from '../../domain/evidence.ts';
import type { Message } from '../../types.ts';
import {
  bookHeadings,
  currentDocument,
  namedBook,
  portableContext,
  projectNotes,
  shelfEvidence,
  searchBook,
} from '../retrievers/reading.ts';
import { prompt } from '../prompts/index.ts';
import { rankCollection } from '../rag/collection-ranking.ts';
import { withEvidence, type AnswerRequest } from '../chains/answer.ts';
import type { DesktopRoute, Route } from './routing.ts';
import type { DiscussionRun } from './ports.ts';
import {
  comparesSelection,
  limitsHistory,
  requestsProjectInventory,
  selectionIsLookupTopic,
} from './intent-policy.ts';
import { companionMessages } from './companion-context.ts';

export interface Prepared {
  aspectEvidence?: { aspect: string; sources: number[] }[];
  request: AnswerRequest;
  history: Message[];
  input: Record<string, unknown>;
}

export async function preparePortable(run: DiscussionRun, route: Route): Promise<Prepared> {
  if (route.kind !== 'portable') throw new Error('跨端检索路由无效。');
  run.progress('正在检索本地原文…');
  const includeHistory = route.limit === null && !limitsHistory(run.turn.question);
  // The shared mobile formatter truncates at eight rounds. Desktop companions
  // supply the same permission-checked history after preparing the evidence.
  const context = await portableContext(run, route.mode, !run.companions && includeHistory);
  const messages: Message[] = context.messages.map((m) =>
    m.role === 'assistant'
      ? { role: 'assistant', content: [{ type: 'text', text: m.content }], stopReason: 'stop' }
      : { role: m.role, content: m.content },
  );
  const promptId = context.aspectEvidence ? 'discussion.local_synthesis' : 'portable.answer';
  if (context.aspectEvidence) messages[0] = { role: 'system', content: prompt(promptId) };
  if (run.companions && includeHistory) {
    const history = companionMessages(run, messages);
    messages.splice(1, messages.length - 2, ...history);
  }
  await run.publish();
  return {
    request: { promptId, messages },
    history: messages.slice(1, -1),
    input: {},
    aspectEvidence: context.aspectEvidence,
  };
}

function chapterEvidence(run: DiscussionRun, chapters: Chapter[]) {
  const { turn } = run;
  const chapterContext = chapters.map(({ title, page, ready, summary, sources }) => ({
    title,
    page,
    ready,
    ...(summary.length && { summary: summary.slice(0, 2) }),
    sources: addSources(turn, sources).map((source) => source.number),
  }));
  turn.chapterCoverage = {
    total: chapterContext.length,
    summarized: chapterContext.filter((c) => c.ready).map((c) => c.title),
    missing: chapterContext.filter((c) => !c.ready).map((c) => c.title),
  };
  run.tracing.event('reading.chapter_coverage', {
    chapterCount: chapterContext.length,
    summarizedCount: turn.chapterCoverage.summarized.length,
    candidateCount: turn.sources.length,
  });
  return chapterContext;
}

function queryKey(query: string) {
  return query.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
}

/** The host fixes the route and document IDs first. Planner text can rank, never expand, that corpus. */
async function preparePlanned(
  run: DiscussionRun,
  route: DesktopRoute,
  plan: RetrievalPlan,
  history: Message[],
): Promise<Prepared> {
  const { turn, item, anchor } = run;
  const { mode, focused, target, shelfScope, wholeBook, comparison } = route;
  const { queries, localQuestion = turn.question } = plan;
  const aspectEvidence: NonNullable<Prepared['aspectEvidence']> = queries.map(({ aspect }) => ({
    aspect,
    sources: [],
  }));
  const includeAnchor = plan.task
    ? plan.task.selection === 'evidence'
    : (!route.webQuery && comparesSelection(run, mode)) ||
      (!selectionIsLookupTopic(localQuestion, mode) &&
        (mode === 'selection' || route.useOrigin || (shelfScope?.includeProjects && !focused)) &&
        !['other', 'projects'].includes(mode) &&
        (mode !== 'shelf' || focused));
  const selected =
    includeAnchor && anchor.text
      ? addSources(turn, [
          {
            kind: 'library',
            document: item.id,
            title: item.title,
            text: anchor.text,
            page: anchor.page,
            start: anchor.start,
            end: anchor.end,
            sourceStart: anchor.sourceStart,
            pilotCitation: anchor.pilotCitation,
          },
        ])
      : [];
  run.progress('正在按问题检索本地原文…');
  const chapterContext = wholeBook && route.whole ? chapterEvidence(run, route.whole) : undefined;
  turn.lookups = [];
  if (focused) turn.focusDocuments = target.books.map((book) => book.id);
  const inventory =
    mode === 'projects' &&
    (plan.task ? plan.task.operation === 'inventory' : requestsProjectInventory(localQuestion));
  if (inventory && queries.length) {
    // Count and descriptions must come from one snapshot, even for a multi-aspect plan.
    const query = [...new Set(queries.map((q) => q.localQuery))].join(' ').slice(0, 500);
    const result = await projectNotes(run, query, undefined, undefined, true);
    const numbers = addSources(turn, result.hits).map((source) => source.number);
    for (const group of aspectEvidence) group.sources = numbers;
    turn.lookups.push({
      query,
      shelfMatches: null,
      projectMatches: result.note ? null : numbers.length,
      ...(result.note && { projectUnavailable: true }),
    });
    if (result.note) {
      turn.searchNote = result.note;
      if (!route.webQuery) throw new Error('未能核实知识库项目，请在同步完成后重试。');
    } else if (result.projectCount !== undefined)
      turn.searchNote = `10-Projects 中有工作资料的项目共 ${result.projectCount} 个，本轮提供 ${numbers.length} 个项目的原文。`;
  } else if (!focused && mode === 'current' && route.allowBook) {
    // One batched lookup retains chapter hints and document locations for comparisons.
    const distinct = new Map<string, Query>();
    for (const { localQuery } of queries) {
      const key = queryKey(localQuery);
      if (distinct.has(key)) continue;
      const sectionHint = comparison?.find(
        (q) => q.sectionHint && localQuery.includes(q.sectionHint),
      )?.sectionHint;
      distinct.set(key, { query: localQuery, ...(sectionHint && { sectionHint }) });
    }
    const bookQueries = [...distinct.values()];
    const groups = await searchBook(run, bookQueries, 'initial');
    const lookups = recordBookLookups(turn, bookQueries, groups);
    const numbers = new Map(lookups.map((g) => [queryKey(g.query), g.sources]));
    for (const [i, { localQuery, aspect }] of queries.entries()) {
      const retained = numbers.get(queryKey(localQuery)) ?? [];
      const overview =
        chapterContext && (queries.length === 1 || isBookOverview(aspect + ' ' + localQuery))
          ? chapterContext.flatMap((c) => c.sources)
          : [];
      aspectEvidence[i].sources = [...new Set([...retained, ...overview])];
      turn.lookups.push({
        query: localQuery,
        shelfScope: 'current',
        shelfMatches: retained.length,
        projectMatches: null,
      });
    }
  } else {
    // Two aspects may share a local search while asking distinct public questions.
    const searched = new Map<
      string,
      {
        hits: Source[];
        shelfMatches: number | null;
        projectMatches: number | null;
        projectUnavailable: boolean;
      }
    >();
    for (const [i, { aspect, localQuery }] of queries.entries()) {
      run.signal.throwIfAborted();
      const narrow = focused
        ? resolveDiscussionBooks(aspect + ' ' + localQuery, item.id, target.books, [], true).books
        : [];
      const books = narrow.length ? narrow : target.books;
      const cacheKey = JSON.stringify([queryKey(localQuery), books.map((book) => book.id)]);
      let found = searched.get(cacheKey);
      if (!found) {
        let hits: Source[] = [];
        if (mode === 'selection') hits.push(...selected);
        else if (shelfScope && mode !== 'projects') {
          const documents = focused ? books.map((book) => book.id) : shelfScope.allowedDocuments;
          hits.push(...(await shelfEvidence(run, documents, shelfScope.excludeOrigin, localQuery)));
        } else if (focused) {
          for (const book of books) hits.push(...(await namedBook(run, book, undefined, localQuery)));
          if (route.useOrigin && !books.some((book) => book.id === item.id) && !narrow.length)
            hits.push(...(await currentDocument(run, localQuery)));
        } else if (mode === 'current') {
          hits.push(...(await currentDocument(run, localQuery)));
          // Generic overview terms may match no indexed passage. Retain the opening
          // excerpt the current-document route already used, with a real citation.
          if (
            !hits.length &&
            queries.length === 1 &&
            anchor.scope === 'document' &&
            ['txt', 'epub', 'web'].includes(item.kind) &&
            /概述|综述|概括|总结|梳理|摘要|主要(?:讲|内容|观点)|summari[sz]e|overview/iu.test(localQuestion)
          ) {
            const body = (await run.loadBody?.()) ?? run.body;
            run.signal.throwIfAborted();
            const text = nearAnchor(body, anchor).slice(0, 850);
            if (text.trim())
              hits.push({
                kind: 'library',
                document: item.id,
                title: item.title,
                text,
                page: null,
                sourceStart: 0,
                sourceEnd: text.length,
              });
          }
        } else if (mode === 'shelf' || mode === 'other' || mode === 'all') {
          hits.push(
            ...(await shelfEvidence(
              run,
              undefined,
              mode === 'other' || plan.task?.selection === 'topic',
              localQuery,
            )),
          );
        }
        const shelfMatches = mode === 'projects' || mode === 'selection' ? null : hits.length;
        let projectUnavailable = false;
        let projectMatches: number | null = null;
        if (mode === 'projects' || mode === 'all') {
          const result = await projectNotes(run, localQuery);
          projectUnavailable = Boolean(result.note);
          projectMatches = projectUnavailable ? null : result.hits.length;
          hits = rankCollection(hits, result.hits);
          if (result.note) turn.searchNote = result.note;
        }
        found = { hits, shelfMatches, projectMatches, projectUnavailable };
        searched.set(cacheKey, found);
      }
      aspectEvidence[i].sources = [...new Set(addSources(turn, found.hits).map((s) => s.number))];
      turn.lookups.push({
        query: localQuery,
        shelfMatches: found.shelfMatches,
        projectMatches: found.projectMatches,
        ...(found.projectUnavailable && { projectUnavailable: true }),
        ...(mode === 'current' && { shelfScope: 'current' as const }),
      });
    }
    if (
      plan.task &&
      mode === 'projects' &&
      !route.webQuery &&
      turn.lookups.every((lookup) => lookup.projectUnavailable)
    )
      throw new Error('本轮无法查阅知识库，请检查连接与同步状态后重试。');
  }
  run.signal.throwIfAborted();
  run.tracing.event('reading.retrieval_result', { scope: mode, retainedCount: turn.sources.length });
  const input = {
    question: localQuestion,
    scope: mode,
    aspectEvidence,
    ...(!includeAnchor && plan.lookupTopic && { lookupTopic: plan.lookupTopic }),
    ...(includeAnchor && { currentDocument: item.title, selection: anchor.text }),
    ...(focused && { requestedDocuments: target.books.map((b) => b.title) }),
    ...(turn.searchNote && { searchNote: turn.searchNote }),
    ...(chapterContext && { chapterContext }),
    ...((comparison || route.forceBook) && { groups: turn.bookLookups }),
    evidence: serializeEvidence(turn.sources, wholeBook ? 540 : 850),
  };
  if (run.companions && !route.restrictHistory) {
    history = companionMessages(run, input);
    if (turn.searchNote) input.searchNote = turn.searchNote;
  }
  await run.publish();
  const promptId = wholeBook
    ? 'discussion.overview'
    : comparison
      ? 'discussion.compare'
      : route.forceBook
        ? 'discussion.grouped'
        : route.directBook && queries.length === 1
          ? 'discussion.locate'
          : 'discussion.local_synthesis';
  return { history, input, aspectEvidence, request: withEvidence(promptId, history, input) };
}

export async function prepareDesktop(run: DiscussionRun, route: DesktopRoute): Promise<Prepared> {
  const { turn, item, body, anchor, tracing, progress } = run;
  const { question: text } = turn;
  const {
    useOrigin,
    focused,
    target,
    localBook,
    comparison,
    directBook,
    selectionOnly,
    forceBook,
    wholeBook,
    whole,
    allowBook,
    choice,
    tools,
  } = route;
  const history: Message[] = (
    route.restrictHistory || run.companions ? [] : run.history.filter((t) => t.state === 'complete').slice(-8)
  ).flatMap<Message>((t) => [
    { role: 'user', content: t.question.slice(0, 1600) },
    { role: 'assistant', content: [{ type: 'text', text: t.reply.slice(0, 2000) }], stopReason: 'stop' },
  ]);
  if (run.companions && run.retrievalPlan?.discussion === 'reflect') {
    const { task, lookupTopic } = run.retrievalPlan;
    const input = {
      question: text,
      discussion: 'reflect',
      ...(anchor.text && (!task || task.selection === 'evidence') && { selection: anchor.text }),
      ...(lookupTopic?.length && { lookupTopic }),
    };
    const messages = route.restrictHistory ? [] : companionMessages(run, input);
    const data = { ...input, ...(turn.searchNote && { searchNote: turn.searchNote }) };
    return {
      history: messages,
      input: data,
      request: withEvidence('discussion.local_synthesis', messages, data),
    };
  }
  if (run.retrievalPlan) return preparePlanned(run, route, run.retrievalPlan, history);
  if (route.shelfScope) {
    const { allowedDocuments, excludeOrigin, includeProjects } = route.shelfScope;
    const knowledgeOnly = route.mode === 'projects';
    progress(knowledgeOnly ? '正在检索个人知识库…' : '正在检索资料并按相关性排序…');
    const shelf = knowledgeOnly ? [] : await shelfEvidence(run, allowedDocuments, excludeOrigin);
    const projects = includeProjects ? await projectNotes(run, text) : undefined;
    run.signal.throwIfAborted();
    if (focused) turn.focusDocuments = target.books.map((book) => book.id);
    if (
      includeProjects &&
      !knowledgeOnly &&
      !focused &&
      anchor.text &&
      !selectionIsLookupTopic(text, route.mode)
    ) {
      addSources(turn, [
        {
          kind: 'library',
          document: item.id,
          title: item.title,
          text: anchor.text,
          page: anchor.page,
          start: anchor.start,
          end: anchor.end,
          sourceStart: anchor.sourceStart,
        },
      ]);
    }
    addSources(turn, rankCollection(shelf, projects?.hits ?? []));
    if (projects?.note) turn.searchNote = projects.note;
    turn.lookups = [
      {
        query: text,
        shelfMatches: knowledgeOnly ? null : shelf.length,
        projectMatches: projects?.note ? null : (projects?.hits.length ?? null),
        ...(projects?.note && { projectUnavailable: true }),
      },
    ];
    tracing.event('reading.retrieval_result', {
      scope: route.mode,
      candidateCount: shelf.length + (projects?.hits.length ?? 0),
      retainedCount: turn.sources.length,
    });
    await run.publish();
    const input = {
      question: text,
      ...(includeProjects && !knowledgeOnly && !focused && { currentDocument: item.title }),
      ...(projects?.note && { searchNote: projects.note }),
      evidence: serializeEvidence(turn.sources),
    };
    return { history, input, request: withEvidence('portable.answer', history, input) };
  }
  if (useOrigin && anchor.text) {
    addSources(turn, [
      {
        kind: 'library',
        document: item.id,
        title: item.title,
        page: anchor.page,
        text: anchor.text,
        start: anchor.start,
        end: anchor.end,
        ...(anchor.pilotCitation && { pilotCitation: true }),
        ...(Number.isSafeInteger(anchor.sourceStart) && { sourceStart: anchor.sourceStart }),
      },
    ]);
  }
  let weakDirect = false;
  if (focused) {
    turn.focusDocuments = target.books.map((book) => book.id);
    progress('正在查阅' + target.books.map((book) => book.title).join('、') + '…');
    for (const book of target.books) addSources(turn, await namedBook(run, book, target.previousQuestion));
    if (useOrigin && !turn.focusDocuments.includes(item.id)) addSources(turn, await currentDocument(run));
  } else if (localBook) {
    const queries = comparison || [{ query: text }];
    const groups = await searchBook(run, queries, 'initial');
    recordBookLookups(turn, queries, groups);
    weakDirect = directBook && !comparison && groups[0]?.confident === false;
  } else if (useOrigin && !selectionOnly && !forceBook && !wholeBook) {
    addSources(turn, await currentDocument(run));
  }
  const chapterContext = wholeBook && whole ? chapterEvidence(run, whole) : undefined;
  const input = {
    question: text,
    currentDocument: useOrigin ? item.title : undefined,
    selection: useOrigin ? anchor.text : '',
    ...(focused && { requestedDocuments: target.books.map((book) => book.title) }),
    surroundingText:
      !useOrigin || selectionOnly || forceBook || localBook || wholeBook
        ? ''
        : nearAnchor(body, anchor).slice(0, 5200),
  };
  const promptId = wholeBook
    ? 'discussion.overview'
    : comparison
      ? 'discussion.compare'
      : directBook
        ? weakDirect
          ? 'discussion.weak_locate'
          : 'discussion.locate'
        : forceBook && /前后章节|前章.{0,15}后章/u.test(text)
          ? 'discussion.chapter_comparison'
          : focused
            ? 'discussion.named_books'
            : 'discussion.system';
  const request = withEvidence(promptId, history, {
    ...input,
    bookHeadings: allowBook && !wholeBook && !localBook ? await bookHeadings(run) : undefined,
    chapterContext,
    groups: comparison ? turn.bookLookups : undefined,
    evidence: serializeEvidence(turn.sources, wholeBook ? 540 : directBook && !comparison ? 720 : 850),
  });
  return { history, input, request: { ...request, tools, choice, mode: weakDirect ? 'buffer' : 'stream' } };
}
