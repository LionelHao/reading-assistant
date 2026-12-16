import type { Book, PastTurn, Shelf, Target } from './reading.ts';
import { citationNumbers } from '../../shared/citations.js';

function titleKey(text: string) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s《》:：]/gu, '');
}

export function matchesBookTitle(title: string, requested: string) {
  const key = titleKey(requested);
  return key.length > 0 && (titleKey(title) === key || titleKey(title.split(/[:：]/u)[0]) === key);
}

/** 只把回复实际引用的外书作为旧会话的指代依据。 */
function citedBooks(turn: PastTurn, origin: string) {
  const cited = citationNumbers(turn.reply);
  return [
    ...new Set(
      turn.sources
        .filter(
          (source) => source.kind === 'library' && source.document !== origin && cited.has(source.number),
        )
        .map((source) => source.document),
    ),
  ];
}

/** 讨论仍绑定原选区，每一轮独立解析这次提问要查阅的书架资料。 */
export function resolveDiscussionBooks(
  question: string,
  origin: string,
  items: Book[],
  turns: PastTurn[],
  strictShelf = false,
): Target {
  const quoted = [...question.matchAll(/《([^《》]+)》/gu)].map((match) => match[1]);
  const unquoted = titleKey(question.replace(/《[^《》]+》/gu, ' '));
  const named = new Set<Book>();
  for (const title of quoted) {
    const key = titleKey(title);
    const exact = items.filter((item) => titleKey(item.title) === key);
    const matches = exact.length ? exact : items.filter((item) => matchesBookTitle(item.title, title));
    if (matches.length > 1)
      return {
        books: [],
        clarification:
          '书架上有多份资料匹配《' + title + '》。请指定完整书名；若版本同名，请打开需要的版本发起讨论。',
      };
    if (matches.length) named.add(matches[0]);
    else if (strictShelf || question.includes('《' + title + '》这本书')) {
      return {
        books: [],
        clarification:
          '在已导入的书架资料中没有匹配到《' + title + '》。请确认书架上的完整名称，或先导入这份资料。',
      };
    }
  }
  for (const item of items) {
    const key = titleKey(item.title);
    if (key.length >= 2 && unquoted.includes(key)) named.add(item);
  }
  if (named.size) {
    const books = [...named];
    if (new Set(books.map((item) => titleKey(item.title))).size !== books.length) {
      return { books: [], clarification: '书架里有同名资料。请打开要查阅的版本，再从该版本发起讨论。' };
    }
    return { books: strictShelf || books.some((item) => item.id !== origin) ? books : [] };
  }

  if (
    quoted.length ||
    /当前(?:打开的)?(?:这本)?书|(?:回到|回看)(?:本书|原文)|原(?:来|先)(?:读|打开|讨论)?的?(?:那本)?书/u.test(
      question,
    )
  )
    return { books: [] };
  const refersBack =
    /那(?:一)?本书|(?:刚才|之前|上(?:一)?轮|前面).{0,15}(?:另一本|那本|参考的书|引用的书)/u.test(question);
  const recent = turns
    .filter((turn) => turn.state === 'complete')
    .slice(-8)
    .reverse();
  const continues = /这(?:一)?本书|^\s*(?:继续|接着|具体说说|再详细|展开讲|还有呢)/u.test(question);
  if (
    !refersBack &&
    (/选区|这段|所选|其他书|其它书|别的书|另一本|项目笔记|知识库/u.test(question) ||
      (!continues && !recent[0]?.focusDocuments?.length))
  )
    return { books: [] };
  for (const turn of refersBack ? recent : recent.slice(0, 1)) {
    const ids = turn.focusDocuments?.filter((id) => id !== origin) ?? citedBooks(turn, origin);
    if (!ids.length) continue;
    const candidates = items.filter((item) => ids.includes(item.id));
    if (ids.length === 1 && candidates.length === 1)
      return { books: candidates, previousQuestion: turn.question };
    if (candidates.length)
      return {
        books: [],
        clarification:
          '上一段讨论涉及多份资料。你想查哪一本？' + candidates.map((item) => item.title).join('、'),
      };
    return { books: [], clarification: '之前引用的资料已不在书架中。请重新导入，或告诉我想查阅的书名。' };
  }
  return refersBack
    ? { books: [], clarification: '你指的是书架上的哪一本书？请告诉我书名。' }
    : { books: [] };
}

/** 按真实资料 ID 取证，书名用于确定范围，问题的主题用于检索正文。 */
export async function searchDiscussionBook(
  shelf: Shelf,
  book: Book,
  question: string,
  previousQuestion: string | undefined,
  signal: AbortSignal,
) {
  let query = question
    .replace(/《([^《》]+)》/gu, (label, title) => (titleKey(title) === titleKey(book.title) ? ' ' : label))
    .replaceAll(book.title, ' ')
    .trim();
  if (previousQuestion && /^(?:继续|接着|具体说说|再详细|展开讲|还有呢)/u.test(query)) {
    query = previousQuestion + ' ' + query;
  }
  query = query || question;
  const hits = await shelf.search(query, { only: book.id, limit: 6, signal });
  if (book.kind === 'pdf' && /哪些|哪几|清单|目录|概览|概述|overview/iu.test(question)) {
    const [contents] = await shelf.searchBook(
      book.id,
      [{ query: '目录 ' + query, sectionHint: '目录' }],
      signal,
    );
    hits.push(...contents.sources);
  }
  return hits;
}
