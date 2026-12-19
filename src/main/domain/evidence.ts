import type { Anchor, Body, Book, Evidence, Group, Query, Source, Turn, Verification } from './reading.ts';
import { samePdfRanges } from './pdf-selection.ts';
export function isBookOverview(question: string) {
  if (/哪一?[页段节处]|哪个小节|(?:写|总结|定义|提到)在(?:哪里|哪一?章)|\bwhich page\b/iu.test(question))
    return false;
  return (
    /整本|整书|全书|全章|各章|按章|逐章|章节.{0,8}(?:脉络|承接|衔接|关系)|whole[ -]book|every chapter/iu.test(
      question,
    ) &&
    /主线|脉络|概览|概述|梳理|综述|总结|概括|承接|衔接|逐章|各章.{0,12}关系|overview|summari[sz]e|outline/iu.test(
      question,
    )
  );
}

/** 拆分明确的两侧证据请求；其他跨章问题仍由检索工具拆解。 */
export function comparisonQueries(question: string, crossChapter: boolean): Query[] | null {
  const paired = question
    .trim()
    .match(
      /^(?:请\s*)?(?:(?:本书|这本书|教材)(?:中|里)?的?\s*)?([\p{L}\p{N}_.-]{2,24})\s*(?:与|和|以及)\s*([\p{L}\p{N}_.-]{2,24}?)\s*(?:分别|各自)([^。！？.!?]{3,100})/u,
    );
  if (
    paired &&
    /两处(?:原文|出处|依据)|(?:各|分别)(?:引用|给出|给|注明)(?:一处|原文|出处|依据)/u.test(question)
  ) {
    const [, left, right, attribute] = paired;
    return [left, right].map((subject) => ({
      query: `${subject} ${attribute.trim()}`,
      sectionHint: subject,
    }));
  }
  if (!crossChapter) return null;
  const match = question
    .trim()
    .match(
      /^(?:请\s*)?(?:跨(?:章节|章)\s*)?(?:对照|比较|对比)\s*(.+?)[，,；;]\s*(?:与|和|以及)\s*(.+?)(?:[，,；;]\s*(?:各|分别|并(?:请)?(?:引用|给出|注明)).*)?[。！？.!?]*$/u,
    );
  if (!match) return null;
  const queries = match.slice(1).map((query) => query.trim());
  return queries.every((query) => query.length >= 6 && query.length <= 500)
    ? queries.map((query) => ({ query }))
    : null;
}

/** 区分篇内核对和事实核查，保留用户明确选择的检索范围。 */
export function factCheckScope(question: string): Verification {
  if (
    /(?:只|仅)(?:根据|依据|参考|使用|用|看|核对)(?:当前)?(?:本篇|本文|本资料|这篇|这份|文章|原文|选区|本书|这本书)|(?:不要|不用|无需)(?:查阅|检索|查|搜索)?(?:其他资料|其他文章|其他书)/u.test(
      question,
    )
  ) {
    return 'document';
  }
  if (
    !/核查|核实|查证|求证|是否属实|真的假的|是真的吗|有这个事实吗|fact[- ]?check|verify (?:this|the claim)/iu.test(
      question,
    )
  ) {
    return null;
  }
  if (/(?:只|仅).{0,10}(?:书架|已导入|导入资料)|(?:不要|不用|无需).{0,5}(?:知识库|项目笔记)/u.test(question))
    return 'shelf';
  if (/(?:只|仅).{0,10}(?:知识库|项目笔记)|(?:不要|不用|无需).{0,5}书架/u.test(question)) return 'projects';
  return 'all';
}

/** 将当前资料和有来源的片段提供给模型，原文始终作为有界的数据字段。 */
export function serializeEvidence(sources: Evidence[], limit = 850) {
  return sources.map(
    ({
      number,
      title,
      text,
      page,
      path,
      locator,
      sectionPath,
      kind,
      interviewQuestion,
      publishedAt,
      retrievedAt,
    }) => ({
      ...(kind === 'web' && { kind, publishedAt, retrievedAt }),
      number,
      title,
      text: text.slice(0, kind === 'project' && interviewQuestion ? 4000 : limit),
      page,
      path,
      locator,
      sectionPath,
    }),
  );
}

/** 匹配 PDF 的兼容字符及段落中的排版空白。 */
export function normalized(text: string) {
  return text.normalize('NFKC').replace(/\s+/g, '');
}

/** 查找选区附近的原文，PDF 以原页为上下文。 */
export function nearAnchor(body: Body, anchor: Anchor) {
  if (anchor.pdfRanges) return anchor.text;
  if (anchor.scope === 'document') return (body.pages?.[0] || body.text || '').slice(0, 5200);
  const text = (body.pages ? body.pages[(anchor.page ?? 1) - 1] : body.text) || '';
  const offset = text.indexOf(anchor.text);
  if (offset >= 0) return text.slice(Math.max(0, offset - 380), offset + anchor.text.length + 380);
  const plain = normalized(text);
  const target = plain.indexOf(normalized(anchor.text));
  if (target >= 0)
    return plain.slice(Math.max(0, target - 350), target + normalized(anchor.text).length + 350);
  return anchor.text;
}

/** 只复制原文和定位，不把标记状态、滚动位置或周边段落带入证据。 */
export function selectionSource(item: Book, anchor: Anchor): Source {
  return {
    kind: 'library',
    document: item.id,
    title: item.title,
    text: anchor.text,
    page: anchor.page,
    ...(anchor.pdfRanges ? { pdfRanges: anchor.pdfRanges } : { start: anchor.start, end: anchor.end }),
    ...(anchor.sourceStart !== undefined && { sourceStart: anchor.sourceStart }),
    ...(anchor.pilotCitation && { pilotCitation: true }),
  };
}

/** Numbers are scoped to one turn. Never renumber an already visible source. */
export function addSources(turn: Turn, results: Source[]) {
  return results.map((result) => {
    const duplicate = turn.sources.find(
      (source) =>
        source.kind === result.kind &&
        source.document === result.document &&
        source.page === result.page &&
        samePdfRanges(source.pdfRanges, result.pdfRanges) &&
        source.text === result.text &&
        source.url === result.url &&
        source.contentHash === result.contentHash &&
        source.sourceStart === result.sourceStart &&
        source.path === result.path &&
        source.locator === result.locator,
    );
    if (duplicate) return duplicate;
    const source = { ...result, number: turn.sources.length + 1 };
    turn.sources.push(source);
    return source;
  });
}

export function recordBookLookups(turn: Turn, queries: Query[], groups: Group[]) {
  return (turn.bookLookups = groups.map(({ query, sources, suggestedChapter }, index) => ({
    query,
    sectionHint: queries[index]?.sectionHint,
    sources: addSources(turn, sources).map((source) => source.number),
    ...(suggestedChapter && { suggestedChapter }),
    ...(!sources.length && { note: '本书未找到这项子问题的证据。' }),
  })));
}
