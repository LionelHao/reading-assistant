/* The exact same file runs in Electron/Node and on-device JavaScriptCore. */
var ReadingRAG = (() => {
  const version = 1;
  const fold = (value) => value.normalize('NFKC').toLowerCase();
  const compact = (value) => fold(value).replace(/\s+/gu, '');
  const projectWords = /知识库|项目(?:笔记|资料|文档|记录|库)|dev[- ]?brain|project (?:notes|knowledge)/iu;
  const bookWords =
    /书架|书籍|哪些书|哪[几一]本|其[他它]书|别的书|另一本|(?:哪些|其[他它]|别的).{0,4}(?:书|资料|文章|网页)|other articles|other books|bookshelf/iu;
  const otherBooks =
    /哪些书|哪几本|还有哪|其[他它]|别的|另[一外]|哪些文章|哪些网页|other articles|other books/iu;
  // Explicit boundaries precede keyword-based routing. Do not let the model expand them.
  function explicitScope(question) {
    const text = fold(question);
    if (
      /(?:只|仅|严格限[于定])[^，。！？,;；\n]{0,6}(?:选区|选段|摘录|所选(?:的)?(?:段落|文字|内容|原文)|选中(?:的)?(?:文字|文本|内容|原文))|(?:only|solely)\s+(?:use\s+)?(?:the\s+)?(?:selection|selected (?:text|passage))/u.test(
        text,
      )
    )
      return 'selection';
    if (
      /(?:只|仅)(?:限于?|根据|依据|参考|使用|用|看|读|查阅|查|核对|基于|在|从)(?:当前|这份|这篇|这段|此)?(?:的)?(?:本篇|本文|本资料|这篇|这份|文章|原文|本书|这本书|书籍|文档|资料|本页|当前页)|(?:不要|不用|无需)(?:查阅|查询?|搜索|参考|检索)?其[他它](?:书|资料|文章)|(?:only|solely)\s+(?:use\s+)?(?:the\s+)?(?:current|this) (?:book|document|article)/u.test(
        text,
      )
    )
      return 'current';
    const excludeProjects =
      /(?:不要|不用|无需)(?:查阅|查询?|搜索|参考|检索)?(?:我的)?(?:项目笔记|项目资料|项目知识库|知识库)/u.test(
        text,
      );
    const excludeShelf = /(?:不要|不用|无需)(?:查阅|查询?|搜索|参考|检索)?(?:我的)?书架/u.test(text);
    const directive =
      /(?:只|仅)(?:限于?|在|从|根据|依据|使用|用|看|查阅|查询?|搜索|检索|参考|核查){0,2}(?:我的|本机|个人|自己的)?(书架|已导入|导入资料|项目笔记|项目资料|项目知识库|知识库|dev[- ]?brain)/u.exec(
        text,
      );
    const restricted = directive?.[1];
    const shelfOnly =
      /^(?:书架|已导入|导入资料)$/u.test(restricted ?? '') ||
      /(?:only|solely)\s+(?:use|search) (?:the |my )?(?:bookshelf|library)/u.test(text);
    const projectOnly =
      Boolean(restricted && !shelfOnly) ||
      /(?:only|solely)\s+(?:use|search) (?:the |my )?(?:project notes|knowledge base)/u.test(text);
    // Excluding one source must not, by itself, grant access to a different one.
    if (excludeShelf && excludeProjects) return 'current';
    if (excludeShelf) return projectOnly || projectWords.test(text) ? 'projects' : 'current';
    if (excludeProjects) return shelfOnly || bookWords.test(text) ? 'shelf' : 'current';
    if (directive) {
      const tail = text.slice(directive.index + directive[0].length);
      if (
        (shelfOnly && /^[和与及、](?:项目笔记|项目知识库|知识库)/u.test(tail)) ||
        (projectOnly && /^[和与及、]书架/u.test(tail))
      )
        return null;
    }
    if (projectOnly) return 'projects';
    if (shelfOnly) return 'shelf';
    return null;
  }
  function scope(question) {
    const boundary = explicitScope(question);
    if (boundary === 'shelf' && otherBooks.test(question)) return 'other';
    if (boundary) return boundary;
    if (projectWords.test(question)) return bookWords.test(question) ? 'all' : 'projects';
    if (bookWords.test(question)) return otherBooks.test(question) ? 'other' : 'shelf';
    if (/《[^》]+》|across (?:the |my )?(?:books|library)/iu.test(question)) return 'shelf';
    return 'current';
  }

  function terms(question) {
    const content = fold(question)
      .replace(/《[^》]+》/gu, ' ')
      .replace(
        /还有哪些|哪些|哪几本|书籍|书架|书里|其他|还有|别的|另一本|这本书|本书|这段|有没有|也提到了?|提到了?|讲到了?|讨论了?|请问|帮我|查找|查询|搜索|查一下|知识库|项目笔记|项目资料|是什么|怎么|如何|有关|关于|有没有|中的|以及|介绍一下|告诉我|为什么|引用|原文/gu,
        ' ',
      );
    const result = new Set();
    for (const word of content.match(/[a-z0-9][a-z0-9._+-]*|[\u3400-\u9fff]+/gu) || []) {
      if (
        word.length < 2 ||
        /^(?:the|in|also|is|are|what|which|other|books|about|do|does|my|of|and|mention|mentions|project|notes)$/u.test(
          word,
        )
      )
        continue;
      if (/^[a-z0-9]/u.test(word) || word.length <= 4) result.add(word);
      else for (let i = 0; i + 1 < word.length; i++) result.add(word.slice(i, i + 2));
    }
    return [...result].slice(0, 32);
  }
  function bookRows(book) {
    const rows = [];
    for (let i = 0; i < book.pages.length; i++) {
      const page = book.pages[i];
      for (let offset = 0; offset < page.length;) {
        let end = Math.min(offset + 680, page.length);
        if (end < page.length) {
          const window = page.slice(offset, end);
          const boundary = Math.max(
            ...['。', '！', '？', '\n', '. '].map((mark) => window.lastIndexOf(mark)),
          );
          if (boundary > 300) end = offset + boundary + 1;
        }
        const raw = page.slice(offset, end);
        const text = raw.trim();
        const start = offset + raw.indexOf(text);
        if (text)
          rows.push({
            kind: 'library',
            document: book.id,
            title: book.title,
            page: book.kind === 'pdf' ? i + 1 : null,
            text,
            start,
            end: start + text.length,
            sourceStart: start,
            sourcePrefix: page.slice(Math.max(0, start - 42), start),
            sourceSuffix: page.slice(start + text.length, start + text.length + 42),
          });
        offset = end;
      }
    }
    return rows;
  }
  const aliases = [
    ['agent', 'agents', '智能体'],
    ['rag', '检索增强生成'],
    ['llm', '大语言模型'],
    ['embedding', '嵌入向量'],
  ];
  function groups(query, anchor, mode) {
    const queryTerms = terms(query);
    const selected = fold(anchor || '')
      .trim()
      .replace(/(\p{Script=Han})\s+(?=\p{Script=Han})/gu, '$1');
    const refersToPerson =
      /[他她]|这(?:位|个)人|这位作者|这名作家|作者(?:是谁|简介)|\b(?:he|she|him|her|this author)\b/iu.test(
        query.replace(/其他|别的/gu, ''),
      );
    const useName =
      mode === 'current' && refersToPerson && /^[\p{L}][\p{L}\p{M} ·.'’-]{0,59}$/u.test(selected);
    const base = useName
      ? [selected, ...queryTerms]
      : queryTerms.length
        ? queryTerms
        : terms(selected).slice(0, 8);
    return [...new Set(base)].map((term) => [
      term,
      ...(aliases.find((group) => group.includes(term)) || []).filter((word) => word !== term),
    ]);
  }

  // Keep the selection as reference [1]. Nearby text has its own quote and locator.
  function nearbySource(book, anchor, endPage) {
    const page = book.kind === 'pdf' ? anchor.page : null;
    const body = book.pages[book.kind === 'pdf' ? page - 1 : 0] || '';
    const base = { kind: 'library', document: book.id, title: book.title, page };
    const prefix = (anchor.sourcePrefix || '').slice(-380);
    const suffix = (anchor.sourceSuffix || '').slice(0, 380);
    const start = anchor.start,
      end = anchor.end;
    let from, to;
    if (page > 0 && body.trim() && body.length <= 1000) {
      from = 0;
      to = body.length;
    } else if (
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      start >= 0 &&
      end > start &&
      end <= body.length &&
      compact(body.slice(start, end)) === compact(anchor.text)
    ) {
      from = Math.max(0, start - 380);
      to = Math.min(body.length, end + 380);
    } else if ((!endPage || endPage === page) && (prefix || suffix)) {
      // PDFKit Live Text and the index can differ in spacing, punctuation or OCR.
      // Use the actual captured neighbors instead of choosing a different occurrence.
      const text = prefix + anchor.text + suffix;
      const capturedStart =
        Number.isSafeInteger(start) && start >= prefix.length ? start - prefix.length : undefined;
      return {
        ...base,
        text,
        start: capturedStart,
        end: capturedStart === undefined ? undefined : capturedStart + text.length,
        pilotCitation: anchor.pilotCitation,
        sourceStart: capturedStart ?? 0,
      };
    } else {
      const offset = body.indexOf(anchor.text);
      if (offset < 0 || offset !== body.lastIndexOf(anchor.text)) return null;
      from = Math.max(0, offset - 380);
      to = Math.min(body.length, offset + anchor.text.length + 380);
    }
    const text = body.slice(from, to);
    if (compact(text) === compact(anchor.text)) return null;
    return {
      ...base,
      text,
      start: from,
      end: to,
      sourceStart: from,
      sourcePrefix: body.slice(Math.max(0, from - 42), from),
      sourceSuffix: body.slice(to, to + 42),
    };
  }
  function authorizedRows(request, books, projects, mode) {
    const key = (title) => compact(title).replace(/[《》]/gu, '');
    const quoted = [...request.question.matchAll(/《([^》]+)》/gu)].map((match) => key(match[1]));
    const named = books.filter((book) => {
      const title = key(book.title);
      return key(request.question).includes(title) || quoted.includes(title.split(/[:：]/u)[0]);
    });
    const wantsArticles = /文章|网页|articles?/iu.test(request.question);
    const wantsBooks = /书籍|哪些书|其[他它]书|[几一]本书|other books/iu.test(request.question);
    const candidates = [];
    if (!['selection', 'projects'].includes(mode)) {
      for (const book of books) {
        if (
          mode === 'other' &&
          ((wantsBooks && !wantsArticles && book.kind === 'web') ||
            (wantsArticles && !wantsBooks && book.kind !== 'web'))
        )
          continue;
        if (
          ((named.length || quoted.length) && !named.includes(book)) ||
          (mode === 'current' && book.id !== request.document) ||
          (mode === 'other' && book.id === request.document)
        )
          continue;
        for (const source of bookRows(book)) candidates.push(source);
      }
    }
    if (mode === 'all' || mode === 'projects') {
      const projectNames = new Set(projects.map((source) => source.path?.split('/')[1]).filter(Boolean));
      const words = new Set(fold(request.question).match(/[a-z0-9]+(?:[-_][a-z0-9]+)*/gu) || []);
      const namedProjects = new Set([...projectNames].filter((name) => words.has(fold(name))));
      for (const source of projects) {
        if (!namedProjects.size || namedProjects.has(source.path?.split('/')[1])) candidates.push(source);
      }
    }
    return candidates;
  }
  function anchorSources(request, books, mode) {
    const sources = [];
    if (request.anchor?.text && ['selection', 'current', 'all'].includes(mode)) {
      // Swift omits nil optionals while Node supplies null for non-PDF anchors.
      sources.push({
        ...request.anchor,
        page: request.anchor.page ?? null,
        kind: 'library',
        document: request.document,
        title: request.title,
      });
      const origin = books.find((book) => book.id === request.document);
      if (origin && mode !== 'selection') {
        const nearby = nearbySource(origin, request.anchor, request.endPage);
        if (nearby) sources.push(nearby);
      }
    }
    return sources;
  }
  function retrieve(query, anchor, mode, candidates, fixed, books) {
    const topics = groups(query, anchor?.text, mode);
    const hits = [];
    const frequencies = topics.map(() => 0);
    for (const source of candidates) {
      const body = compact(source.text);
      const title = compact((source.path || '') + ' ' + source.title);
      const counts = topics.map((group) => {
        let weight = 0;
        for (const [i, term] of group.entries()) {
          const literal = /^[a-z0-9]/u.test(term);
          const haystack = literal ? fold(source.text) : body;
          let at = -1,
            n = 0;
          while ((at = haystack.indexOf(term, at + 1)) !== -1 && n < 4) {
            if (
              !literal ||
              (!/[a-z0-9]/u.test(haystack[at - 1] || '') &&
                !/[a-z0-9]/u.test(haystack[at + term.length] || ''))
            )
              n++;
          }
          weight = Math.max(
            weight,
            (n ? 1 + Math.log(n) : 0) * (i ? 0.68 : 1) +
              (source.kind === 'project' && title.includes(term) ? 0.45 : 0),
          );
        }
        return weight;
      });
      if (counts.some(Boolean)) {
        counts.forEach((n, i) => {
          if (n) frequencies[i]++;
        });
        hits.push({ source, counts, order: hits.length });
      }
    }
    for (const hit of hits)
      hit.score = hit.counts.reduce(
        (sum, n, i) => sum + n * Math.log(1 + (candidates.length + 1) / (frequencies[i] + 1)),
        0,
      );
    hits.sort((a, b) => b.score - a.score || a.order - b.order);
    const sources = [...fixed],
      perDocument = new Map(),
      pages = new Set();
    const nearby = fixed[1];
    if (
      nearby?.page != null &&
      nearby.text === books.find((b) => b.id === nearby.document)?.pages[nearby.page - 1]
    )
      pages.add(JSON.stringify([nearby.document, nearby.page]));
    for (const { source } of hits) {
      const id = source.document || source.path;
      const location = JSON.stringify([id, source.page ?? source.locator ?? source.start]);
      if (
        (perDocument.get(id) || 0) >= 3 ||
        pages.has(location) ||
        sources.some((s) => s.document === source.document && s.text === source.text)
      )
        continue;
      sources.push(source);
      pages.add(location);
      perDocument.set(id, (perDocument.get(id) || 0) + 1);
      if (sources.length >= 7) break;
    }
    return sources.map((source, i) => ({ ...source, number: i + 1 }));
  }
  function prepare(request, books, projectRows, template) {
    if (template?.id !== 'portable.answer' || !template.text || !template.version || !template.sha256) {
      throw new Error('缺少跨端阅读提示词或版本信息。');
    }
    const sorted = [...books].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // Desktop supplies an already authorized scope. Search terms only rank passages within it.
    const mode = request.retrieval?.scope ?? scope(request.question);
    const candidates = authorizedRows(request, sorted, projectRows, mode);
    const fixed = anchorSources(request, sorted, mode);
    const planned = request.retrieval?.queries;
    let sources, aspectEvidence;
    if (planned?.length) {
      sources = fixed.map((source, i) => ({ ...source, number: i + 1 }));
      const cached = new Map();
      const passages = [...fixed, ...candidates];
      aspectEvidence = planned.map(({ aspect, localQuery }) => {
        if (mode === 'selection') return { aspect, sources: sources.map((source) => source.number) };
        const key = localQuery.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
        if (cached.has(key)) return { aspect, sources: cached.get(key) };
        const matches = retrieve(localQuery, request.anchor, mode, passages, [], sorted);
        const numbers = matches.map((match) => {
          const found = sources.find(
            (s) =>
              s.kind === match.kind &&
              s.document === match.document &&
              s.page === match.page &&
              s.path === match.path &&
              s.locator === match.locator &&
              s.sourceStart === match.sourceStart &&
              s.text === match.text,
          );
          if (found) return found.number;
          const number = sources.length + 1;
          sources.push({ ...match, number });
          return number;
        });
        cached.set(key, numbers);
        return { aspect, sources: numbers };
      });
    } else {
      sources = retrieve(request.question, request.anchor, mode, candidates, fixed, sorted);
    }
    const evidence = sources.map(({ number, title, page, text, path, locator }) => ({
      number,
      title,
      page,
      text,
      path,
      locator,
    }));
    const messages = [
      { role: 'system', content: template.text },
      ...(explicitScope(request.question) !== null ? [] : request.history || []).slice(-8).flatMap((turn) => [
        { role: 'user', content: turn.question.slice(0, 1600) },
        { role: 'assistant', content: turn.reply.slice(0, 2000) },
      ]),
      {
        role: 'user',
        content: JSON.stringify({
          question: request.question,
          ...((!planned || ['current', 'all', 'selection'].includes(mode)) && {
            currentDocument: request.title,
          }),
          ...(aspectEvidence && { scope: mode, aspectEvidence }),
          evidence,
        }),
      },
    ];
    const prompt = { id: template.id, version: template.version, sha256: template.sha256 };
    return { version, scope: mode, sources, messages, prompt, ...(aspectEvidence && { aspectEvidence }) };
  }
  return { version, explicitScope, scope, prepare };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = ReadingRAG;
