import { resolveDiscussionBooks } from '../../domain/books.ts';
import { narrowScope } from '../../domain/companion-context.ts';
import { comparisonQueries, factCheckScope, isBookOverview } from '../../domain/evidence.ts';
import type { Target } from '../../domain/reading.ts';
import { bookSearchTool, searchTool, type ToolSpec } from '../../tools.ts';
import type { ModelRequest } from '../../llm.ts';
import {
  automaticSources,
  desktopScope,
  excludesShelfOrigin,
  explicitLocalScope,
  permitsDiscussion,
  planningAccess,
  retrievalBounds,
} from './intent-policy.ts';
import { visibleTurn } from './companion-context.ts';
import { bookOverview } from '../retrievers/reading.ts';
import type { DiscussionRun } from './ports.ts';

export const force = (name: string) => ({ type: 'function' as const, function: { name } });

/** Scope is decided before opening a catalogue or handing tools to a model. */
export async function routeQuestion(run: DiscussionRun) {
  const { item, anchor, history, selectionOnlyDocument, library, portable, tracing } = run;
  const text = run.retrievalPlan?.localQuestion ?? run.turn.question;
  const hardScope = item.id === selectionOnlyDocument ? 'selection' : explicitLocalScope(run.turn.question);
  const limit = hardScope === 'other' ? 'shelf' : hardScope === 'all' ? null : hardScope;
  const plan = run.retrievalPlan;
  if (plan?.clarification) return { kind: 'clarification' as const, reply: plan.clarification };
  if (run.companions && !plan) throw new Error('伙伴讨论缺少可执行的计划。');
  const reflect = plan?.discussion === 'reflect';
  if (
    reflect &&
    (plan.queries.length ||
      !(plan.task
        ? planningAccess(run, retrievalBounds(run)).direct
        : permitsDiscussion(run, retrievalBounds(run))))
  )
    throw new Error('本轮不能跳过原文查证。');
  const sources = automaticSources(run);
  const requested = hardScope ?? plan?.scope ?? desktopScope(text);
  const discarded = excludesShelfOrigin(run, requested);
  const mode = narrowScope(discarded ? 'other' : requested, sources);
  const selectionOnly = mode === 'selection';
  const verification = limit === 'current' ? 'document' : factCheckScope(text);
  const allowExternal = !reflect && !selectionOnly && verification !== 'document';
  const requestsShelf = allowExternal && (mode === 'shelf' || mode === 'other' || mode === 'all');
  const excludeOrigin =
    mode === 'other' || sources?.current === false || (requestsShelf && plan?.task?.selection === 'topic');
  const restrictHistory = hardScope !== null || discarded;
  // A web-only command can explicitly exclude the shelf. The shared local router maps
  // that exclusion to 'current', so decide the positive web-only boundary separately.
  const onlyWeb = run.webIntent?.kind === 'search' && run.webIntent.onlyWeb;
  const webAllowed = plan || restrictHistory ? retrievalBounds(run).allowWeb : onlyWeb || allowExternal;
  const intent = run.publicWeb && item.id !== selectionOnlyDocument && webAllowed ? run.webIntent : undefined;
  if (intent && intent.kind !== 'none' && run.publicWeb) {
    if (!(await run.publicWeb.enabled())) {
      return { kind: 'clarification' as const, reply: '桌面联网搜索已关闭。可以在设置中开启后再问。' };
    }
    if (intent.kind === 'needs_query') {
      return {
        kind: 'clarification' as const,
        reply: '请在同一条问题中写出可以公开的搜索词，例如“请上网查大气河的定义”。',
      };
    }
    if (intent.onlyWeb) {
      tracing.event('reading.route', { route: 'public_web', scope: 'web' });
      return { kind: 'web_only' as const, mode: 'web' as const, limit: null, webQuery: intent.query };
    }
  }
  const webQuery = intent?.kind === 'search' ? intent.query : undefined;
  // Resolve an explicitly mentioned title or previous book against local metadata before
  // reading any body. A host-locked current/selection request stays inside its document.
  const useCatalogue =
    !reflect && (!plan || requestsShelf || (mode === 'current' && !retrievalBounds(run).locked));
  const items =
    useCatalogue && allowExternal && mode !== 'projects' && verification !== 'projects'
      ? sources?.shelf === false
        ? [item]
        : (await library.list?.())?.items
      : undefined;
  const visible = items?.filter(
    (book) =>
      (book.id !== item.id || !excludeOrigin) &&
      ['pdf', 'txt', 'epub', 'web'].includes(book.kind) &&
      (portable?.allowsDocument?.(item.id, book.id) ?? true),
  );
  const eligible = visible?.filter((book) => {
    const material = plan?.task?.material;
    if (
      requestsShelf &&
      material &&
      material !== 'any' &&
      (material === 'articles') !== (book.kind === 'web')
    )
      return false;
    if (mode !== 'other') return true;
    const articles = /文章|网页|articles?/iu.test(text);
    const books = /书籍|哪些书|其[他它]的?书(?!架)|别的书(?!架)|[几一]本书|other books/iu.test(text);
    return articles === books || (articles ? book.kind === 'web' : book.kind !== 'web');
  });
  // New catalogue searches must not silently inherit the last named title. A genuine
  // reference such as “刚才提到的另一本书” still resolves against the prior turn.
  const refersBack = /那(?:一)?本书|(?:刚才|之前|上(?:一)?轮|前面).{0,15}(?:另一本|参考的书|引用的书)/u.test(
    text,
  );
  const target: Target = eligible
    ? resolveDiscussionBooks(
        text,
        item.id,
        eligible,
        restrictHistory || (requestsShelf && !refersBack)
          ? []
          : history.filter((turn) => visibleTurn(run, turn)),
        requestsShelf,
      )
    : { books: [] };
  const selectedLookup =
    anchor.scope !== 'document' &&
    Boolean(anchor.text) &&
    !verification &&
    !target.books.length &&
    !target.clarification &&
    !/跨章|前后章节|各章|逐章|全书|章节.{0,8}(?:比较|对照)|目录|综述|概览|那本书/u.test(text);
  if (
    !reflect &&
    (!plan?.task || plan.task.selection === 'evidence') &&
    !(run.companions && selectionOnly && !anchor.text) &&
    portable &&
    ['pdf', 'txt', 'epub', 'web'].includes(item.kind) &&
    item.id !== selectionOnlyDocument &&
    (selectionOnly || (mode === 'current' && selectedLookup))
  ) {
    tracing.event('reading.route', { route: 'portable', scope: mode, selectionOnly });
    return { kind: 'portable' as const, mode, limit, webQuery };
  }
  if (target.clarification && webQuery) {
    // A title absent from the shelf can still be the user's explicit public query.
    run.turn.searchNote = '本地未确定对应的资料版本，本轮查阅公开网页。';
    tracing.event('reading.route', { route: 'public_web', scope: 'web' });
    return { kind: 'web_only' as const, mode: 'web' as const, limit: null, webQuery };
  }
  if (target.clarification) {
    tracing.event('reading.route', { route: 'clarification', scope: mode, selectionOnly });
    return { kind: 'clarification' as const, reply: target.clarification };
  }
  const focused = target.books.length > 0;
  const knowledgeOnly = mode === 'projects';
  const directShelf = requestsShelf && eligible !== undefined && (!focused || mode === 'all');
  const shelfScope =
    directShelf || knowledgeOnly
      ? {
          allowedDocuments: (focused ? target.books : (eligible ?? [])).map((book) => book.id),
          excludeOrigin,
          includeProjects: knowledgeOnly || mode === 'all',
        }
      : undefined;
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
    !excludeOrigin &&
    !shelfScope &&
    mode !== 'projects' &&
    limit !== 'projects' &&
    (!focused ||
      target.books.some((book) => book.id === item.id) ||
      /选区|这段|所选|这(?:个|篇)文本|当前(?:书|文章|资料)|原文.{0,8}改写|改写.{0,8}原文/u.test(text) ||
      (/本书|两本书/u.test(text.replace(/这本书/gu, '')) && /对照|对比|比较|异同/u.test(text)));
  const allowBook =
    !reflect &&
    (!plan || mode === 'current') &&
    !shelfScope &&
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
  if (!shelfScope && !focused && !wholeBook && !localBook) {
    if (allowExternal && !forceBook) tools.push(searchTool);
    if (allowBook) tools.push(bookSearchTool);
  }
  let choice: ModelRequest['toolChoice'] = 'none';
  if (tools.includes(searchTool) && (verification || asksForLookup)) choice = force(searchTool.name);
  else if (forceBook) choice = force(bookSearchTool.name);
  else if (tools.length) choice = 'auto';
  let route = 'current_document';
  if (reflect) route = 'reflect';
  else if (knowledgeOnly) route = 'knowledge_base';
  else if (directShelf) route = 'hybrid_shelf';
  else if (selectionOnly) route = 'selection';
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
    webQuery,
    route,
    mode,
    limit,
    selectionOnly,
    verification,
    target,
    shelfScope,
    restrictHistory,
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
