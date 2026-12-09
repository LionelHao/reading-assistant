import { addSources, nearAnchor, recordBookLookups, serializeEvidence } from '../../domain/evidence.ts';
import type { Message } from '../../types.ts';
import {
  bookHeadings,
  currentDocument,
  namedBook,
  portableContext,
  searchBook,
} from '../retrievers/reading.ts';
import { withEvidence, type AnswerRequest } from '../chains/answer.ts';
import type { DesktopRoute, Route } from './routing.ts';
import type { DiscussionRun } from './ports.ts';

export interface Prepared {
  request: AnswerRequest;
  history: Message[];
  input: Record<string, unknown>;
}

export async function preparePortable(run: DiscussionRun, route: Route): Promise<Prepared> {
  if (route.kind !== 'portable') throw new Error('跨端检索路由无效。');
  run.progress('正在检索本地原文…');
  const context = await portableContext(run, route.mode, route.limit === null);
  await run.publish();
  const messages: Message[] = context.map((m) =>
    m.role === 'assistant'
      ? { role: 'assistant', content: [{ type: 'text', text: m.content }], stopReason: 'stop' }
      : { role: m.role, content: m.content },
  );
  return { request: { promptId: 'portable.answer', messages }, history: [], input: {} };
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
  const chapterContext = wholeBook
    ? whole?.map(({ title, page, summary, sources, ready }) => ({
        title,
        page,
        ready,
        ...(summary.length && { summary: summary.slice(0, 2) }),
        sources: addSources(turn, sources).map((source) => source.number),
      }))
    : undefined;
  if (chapterContext) {
    turn.chapterCoverage = {
      total: chapterContext.length,
      summarized: chapterContext.filter((c) => c.ready).map((c) => c.title),
      missing: chapterContext.filter((c) => !c.ready).map((c) => c.title),
    };
    tracing.event('reading.chapter_coverage', {
      chapterCount: chapterContext.length,
      summarizedCount: turn.chapterCoverage.summarized.length,
      candidateCount: turn.sources.length,
    });
  }
  const history: Message[] = (
    route.limit !== null ? [] : run.history.filter((t) => t.state === 'complete').slice(-8)
  ).flatMap<Message>((t) => [
    { role: 'user', content: t.question.slice(0, 1600) },
    { role: 'assistant', content: [{ type: 'text', text: t.reply.slice(0, 2000) }], stopReason: 'stop' },
  ]);
  const input = {
    question: text,
    currentDocument: item.title,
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
