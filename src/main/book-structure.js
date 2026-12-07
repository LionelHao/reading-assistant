const heading = /^(?:第[〇零一二两三四五六七八九十百千万0-9]+\s*[章节卷篇部回]\s*\S.*|Chapter\s+\d+\s*\S.*|(?:\d+\.){1,3}\d+\s+\S.*)$/iu;
const frontMatter = /^(?:目录|目次|版权(?:页|声明|信息)?|数字版权声明|table\s+of\s+contents|contents|copyright)$/iu;
const canonical = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** 解析 PDF.js 书签中的命名目标、页引用和直接页序号。 */
export async function readBookOutline(bytes, pageCount, signal) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  signal?.throwIfAborted();
  const task = getDocument({ data: Uint8Array.from(bytes), verbosity: 0, isEvalSupported: false });
  let closing;
  const close = () => closing ??= task.destroy();
  const abort = () => { void close().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const pdf = await task.promise;
    const sections = [];
    async function visit(entries, parent = null) {
      for (const entry of entries) {
        signal?.throwIfAborted();
        let page;
        try {
          const target = typeof entry.dest === 'string' ? await pdf.getDestination(entry.dest) : entry.dest;
          const reference = target?.[0];
          if (reference != null) page = 1 + (Number.isInteger(reference) ? reference : await pdf.getPageIndex(reference));
        } catch {
          // 有的书签指向文件外部或无效位置，其子书签仍可能有效。
        }
        const title = entry.title?.trim();
        let current = parent;
        if (title && page >= 1 && page <= pageCount) {
          current = sections.length + 1;
          sections.push({ id: current, parent, title, page, origin: 'outline' });
        }
        await visit(entry.items || [], current);
      }
    }
    await visit(await pdf.getOutline() || []);
    return sections;
  } finally {
    signal?.removeEventListener('abort', abort);
    await close();
  }
}

function lines(text) {
  return [...text.matchAll(/[^\r\n]+/gu)].map(match => ({
    text: match[0].trim(), offset: match.index + match[0].length - match[0].trimStart().length,
  }));
}

function fallbackSections(pageLines) {
  const sections = [];
  let chapter = null;
  const seen = new Set();
  for (const [index, entries] of pageLines.entries()) {
    for (const { text, offset } of entries) {
      if (text.length > 100 || /[.…·]{3,}/u.test(text) || !heading.test(text) || seen.has(canonical(text))) continue;
      seen.add(canonical(text));
      const id = sections.length + 1;
      const subsection = /^\d/u.test(text);
      if (!subsection) chapter = id;
      sections.push({ id, parent: subsection ? chapter : null, title: text, page: index + 1, offset, origin: 'heading' });
    }
  }
  if (sections.length >= 2) return sections;
  return Array.from({ length: Math.ceil(pageLines.length / 12) }, (_, index) => {
    const page = index * 12 + 1;
    return { id: index + 1, parent: null, title: `第 ${page}–${Math.min(page + 11, pageLines.length)} 页`,
      page, offset: 0, origin: 'pages' };
  });
}

/** 书签可以共用一页。用单独的标题行区分，只有可确认的边界才参与切片。 */
export function buildBookStructure(pages, outline) {
  const pageLines = pages.map(lines);
  const sections = outline.length ? outline.map(entry => ({ ...entry, offset: null })) : fallbackSections(pageLines);
  const byId = new Map(sections.map(section => [section.id, section]));
  const byPage = new Map();
  for (const section of sections) {
    const onPage = byPage.get(section.page) || [];
    onPage.push(section);
    byPage.set(section.page, onPage);
    const parent = byId.get(section.parent);
    section.path = parent ? parent.path + ' / ' + section.title : section.title;
  }
  const coarseAnchors = [];
  for (const [page, onPage] of byPage) {
    if (onPage[0].origin !== 'outline') continue;
    let last = -1;
    for (const section of onPage) {
      const title = canonical(section.title);
      const matches = pageLines[page - 1].filter(line => line.offset >= last && canonical(line.text) === title);
      if (matches.length === 1) {
        section.offset = matches[0].offset;
        last = section.offset;
      }
    }
    const first = onPage[0];
    if (first.offset !== null) continue;
    if (onPage.length === 1 || onPage.some(section => section.parent === first.id)) first.offset = 0;
    else coarseAnchors.push({ ...byId.get(first.parent), id: first.parent, page, offset: 0 });
  }
  const anchors = [...sections.filter(section => section.offset !== null), ...coarseAnchors]
    .sort((a, b) => a.page - b.page || a.offset - b.offset || a.id - b.id);
  const snippets = [];
  let current;
  let next = 0;
  for (const [index, text] of pages.entries()) {
    const page = index + 1;
    let start = 0;
    for (; anchors[next]?.page === page; next += 1) {
      const section = anchors[next];
      addSpans(text, page, start, section.offset, current, snippets);
      current = section;
      start = section.offset;
    }
    addSpans(text, page, start, text.length, current, snippets);
  }
  return { sections, snippets };
}

function addSpans(text, page, start, end, section, snippets) {
  const navigation = section?.title ? frontMatter.test(section.title) : false;
  for (let from = start; from < end;) {
    let to = Math.min(from + 850, end);
    if (to < end) {
      const window = text.slice(from + 600, to);
      const breaks = [...window.matchAll(/[\n。！？；]|[.!?;](?=\s)/gu)];
      if (breaks.length) to = from + 601 + breaks.at(-1).index;
      else if (/[\uDC00-\uDFFF]/u.test(text[to])) to -= 1;
    }
    const slice = text.slice(from, to);
    const quote = slice.trim();
    if (quote) {
      const sourceStart = from + slice.length - slice.trimStart().length;
      const sourceEnd = sourceStart + quote.length;
      snippets.push({ page, text: quote, section: section?.id ?? null, sectionPath: section?.path ?? '',
        sourceStart, sourceEnd, navigation: Number(navigation),
        sourcePrefix: text.slice(Math.max(0, sourceStart - 70), sourceStart),
        sourceSuffix: text.slice(sourceEnd, sourceEnd + 70) });
    }
    from = to;
  }
}

function sectionNumber(value) {
  return value.normalize('NFKC').match(/^(?:[a-z0-9]+(?:\.\d+)+|第\s*[\d〇零一二两三四五六七八九十]+\s*[章节]|附录\s*[a-z]|chapter\s+\d+)(?=$|[^\d.])/iu)?.[0]
    .replace(/\s+/gu, '').toLowerCase();
}

export function matchBookSection(sections, hint) {
  const value = hint?.trim();
  if (!value) return null;
  const term = canonical(value);
  const fullTitle = sections.find(section => canonical(section.path) === term);
  if (fullTitle) return fullTitle;
  const subsection = value.normalize('NFKC').match(/\b[a-z0-9]+(?:\.\d+)+\b/giu)?.at(-1)?.toLowerCase();
  const numbered = subsection && sections.filter(section => sectionNumber(section.title) === subsection);
  if (numbered?.length === 1) return numbered[0];
  const number = sectionNumber(value);
  const specific = sections.filter(section => section.parent !== null && term.includes(canonical(section.title)));
  if (specific.length === 1) return specific[0];
  const exact = sections.filter(section => canonical(section.title) === term ||
    (number && sectionNumber(section.title) === number));
  if (exact.length === 1) return exact[0];
  if (exact.length || term.length < 4) return null;
  const named = sections.filter(section => canonical(section.title).includes(term));
  return named.length === 1 ? named[0] : null;
}
