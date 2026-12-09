import ReadingRAG from '../../../shared/reading-rag.cjs';
import { resolveDiscussionBooks } from '../../domain/books.ts';
import { comparisonQueries, factCheckScope, isBookOverview } from '../../domain/evidence.ts';
import type { Target } from '../../domain/reading.ts';
import { bookSearchTool, searchTool, type ToolSpec } from '../../tools.ts';
import type { ModelRequest } from '../../llm.ts';
import { bookOverview } from '../retrievers/reading.ts';
import type { DiscussionRun } from './ports.ts';

export const force = (name: string) => ({ type: 'function' as const, function: { name } });

/** Scope is decided before opening a catalogue or handing tools to a model. */
export async function routeQuestion(run: DiscussionRun) {
  const { item, anchor, history, selectionOnlyDocument, library, portable, tracing } = run;
  const text = run.turn.question;
  const limit = item.id === selectionOnlyDocument ? 'selection' : ReadingRAG.explicitScope(text);
  const selectionOnly = limit === 'selection';
  const mode = selectionOnly ? 'selection' : ReadingRAG.scope(text);
  const verification = limit === 'current' ? 'document' : factCheckScope(text);
  const allowExternal = !selectionOnly && verification !== 'document';
  const externalLookup = allowExternal && ['other', 'shelf', 'projects', 'all'].includes(mode);
  const target: Target =
    allowExternal &&
    (!portable || !externalLookup) &&
    library.list &&
    verification !== 'projects' &&
    limit !== 'projects'
      ? resolveDiscussionBooks(text, item.id, (await library.list()).items, limit ? [] : history)
      : { books: [] };
  const selectedLookup =
    anchor.scope !== 'document' &&
    Boolean(anchor.text) &&
    !verification &&
    !target.books.length &&
    !target.clarification &&
    !/跨章|前后章节|各章|逐章|全书|章节.{0,8}(?:比较|对照)|目录|综述|概览|那本书/u.test(text);
  if (
    portable &&
    ['pdf', 'txt', 'web'].includes(item.kind) &&
    item.id !== selectionOnlyDocument &&
    (externalLookup || selectionOnly || selectedLookup)
  ) {
    tracing.event('reading.route', { route: 'portable', scope: mode, selectionOnly });
    return { kind: 'portable' as const, mode, limit };
  }
  if (target.clarification) {
    tracing.event('reading.route', { route: 'clarification', scope: mode, selectionOnly });
    return { kind: 'clarification' as const, reply: target.clarification };
  }
  const focused = target.books.length > 0;
  const asksForLookup =
    allowExternal &&
    (limit === 'projects' ||
      limit === 'shelf' ||
      /对照.{0,12}其他|查.{0,8}(我的|个人|其他).{0,8}(知识库|书|文章|笔记)|(?:从|在)(?:我的|个人|这个)?知识库.{0,8}(找|查|搜索)/iu.test(
        text,
      ) ||
      (!focused &&
        /(?:其他|其它|别的|另一[本篇份])(?:的)?(?:书|文章|资料)|compare.{0,35}(other|library)/iu.test(text)));
  const useOrigin =
    limit !== 'projects' &&
    (!focused ||
      target.books.some((book) => book.id === item.id) ||
      /选区|这段|所选|这(?:个|篇)文本|当前(?:书|文章|资料)|原文.{0,8}改写|改写.{0,8}原文/u.test(text) ||
      (/本书|两本书/u.test(text.replace(/这本书/gu, '')) && /对照|对比|比较|异同/u.test(text)));
  const allowBook =
    !focused &&
    item.kind === 'pdf' &&
    !selectionOnly &&
    !asksForLookup &&
    (!verification || verification === 'document');
  const crossChapter =
    /跨章|前后章节|第.{1,8}章.{1,50}第.{1,8}章|(?:串联|联系|比较|对照).{0,20}(?:本书|书中|章节)|(?:本书|书中).{0,100}(?:附录|串联)|(?:compare|connect|across).{0,40}(?:chapters|appendix)/iu.test(
      text,
    );
  const whole =
    allowBook && anchor.scope === 'document' && isBookOverview(text) ? await bookOverview(run) : null;
  const wholeBook = Boolean(whole?.length);
  const comparison = allowBook && !wholeBook ? comparisonQueries(text, crossChapter) : null;
  const forceBook = allowBook && crossChapter && !wholeBook && !comparison;
  const directBook = allowBook && anchor.scope === 'document' && !forceBook && !wholeBook;
  const localBook = directBook || Boolean(comparison);
  const tools: ToolSpec[] = [];
  if (!wholeBook && !localBook) {
    if (allowExternal && !forceBook && (!focused || verification || asksForLookup)) tools.push(searchTool);
    if (allowBook) tools.push(bookSearchTool);
  }
  let choice: ModelRequest['toolChoice'] = 'none';
  if (allowExternal && (verification || asksForLookup)) choice = force(searchTool.name);
  else if (forceBook) choice = force(bookSearchTool.name);
  else if (tools.length) choice = 'auto';
  let route = 'current_document';
  if (selectionOnly) route = 'selection';
  else if (wholeBook) route = 'whole_book';
  else if (focused) route = 'named_books';
  else if (comparison) route = 'book_comparison';
  else if (directBook) route = 'book_direct';
  else if (forceBook) route = 'book_tool';
  else if (allowExternal && verification) route = 'fact_check';
  else if (asksForLookup) route = 'external_tool';
  tracing.event('reading.route', {
    route,
    scope: mode,
    selectionOnly,
    externalAllowed: allowExternal,
    verification: verification ?? 'none',
    toolChoice: typeof choice === 'string' ? choice : choice.function.name,
  });
  return {
    kind: 'desktop' as const,
    route,
    mode,
    limit,
    selectionOnly,
    verification,
    target,
    focused,
    useOrigin,
    allowBook,
    whole,
    wholeBook,
    comparison,
    forceBook,
    directBook,
    localBook,
    tools,
    choice,
  };
}
export type Route = Awaited<ReturnType<typeof routeQuestion>>;
export type DesktopRoute = Extract<Route, { kind: 'desktop' }>;
