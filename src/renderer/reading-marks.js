import '../shared/article-dom.js';
import { foldPilotCitation } from '../shared/pilot-citation.js';

const compact = text => text.replace(/\s+/gu, '');
export const selectionLimit = 4000;

// PDF.js 的 br 不占字层偏移。个人摘录保存原始页（含换行）的位置，
// 使页码可独立裁去。OCR 的换行已经是文字节点，不用转换。
export function pdfBookOffsets({pages, ocrPages}) {
  function nativePage(part) {
    return part.page && !ocrPages?.[part.page] ? pages[part.page - 1] : undefined;
  }
  function fromLayer(part) {
    const source = nativePage(part);
    if (!source) return part;
    let {start, end} = part;
    for (let at = source.indexOf('\n'); at !== -1 && at < end; at = source.indexOf('\n', at + 1)) {
      if (at <= start) start++;
      end++;
    }
    const text = source.slice(start, end);
    if (text.replaceAll('\n', '') !== part.text) return null;
    return {page: part.page, start, end, text};
  }
  function toLayer(mark) {
    const parts = [];
    for (const part of mark.parts) {
      const source = nativePage(part);
      if (!source) {
        parts.push(part);
        continue;
      }
      if (source.slice(part.start, part.end) !== part.text) return null;
      const start = source.slice(0, part.start).replaceAll('\n', '').length;
      const text = part.text.replaceAll('\n', '');
      if (text) parts.push({page: part.page, start, end: start + text.length, text});
    }
    return parts.length ? {...mark, parts} : null;
  }
  return {fromLayer, toLayer};
}

// 表格按单栏滚动。定位按钮与原生选区只命中滚动容器内可见的字。
function clipToTable(rect, bounds) {
  if (!bounds) return rect;
  const left = Math.max(rect.left, bounds.left);
  const top = Math.max(rect.top, bounds.top);
  const right = Math.min(rect.right, bounds.right);
  const bottom = Math.min(rect.bottom, bounds.bottom);
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

/** 选区偏移相对于当前固定资料版本的正文，PDF 的偏移相对于当前页。 */
function textIndex(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts = [];
  let length = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.length) continue;
    parts.push({ node, start: length, end: length + node.length, index: parts.length });
    length += node.length;
  }
  const text = parts.map(part => part.node.data).join('');
  const byNode = new Map(parts.map(part => [part.node, part]));

  function offset(node, at) {
    if (byNode.has(node)) return byNode.get(node).start + at;
    const prefix = document.createRange();
    prefix.selectNodeContents(root);
    prefix.setEnd(node, at);
    return prefix.toString().length;
  }

  function range(start, end) {
    if (start < 0 || end <= start || end > length) return null;
    function partAt(offset, isEnd) {
      let lo = 0;
      let hi = parts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (parts[mid].end < offset || (!isEnd && parts[mid].end === offset)) lo = mid + 1;
        else hi = mid;
      }
      return parts[lo];
    }
    const first = partAt(start, false);
    const last = partAt(end, true);
    const selected = document.createRange();
    selected.setStart(first.node, start - first.start);
    selected.setEnd(last.node, end - last.start);
    return selected;
  }

  // Use text fragments so selections spanning markup do not paint entire elements.
  function textRects(selected) {
    const first = byNode.get(selected.startContainer).index;
    const last = byNode.get(selected.endContainer).index;
    const fragment = document.createRange();
    const rects = [];
    for (let i = first; i <= last; i++) {
      const { node } = parts[i];
      fragment.setStart(node, i === first ? selected.startOffset : 0);
      fragment.setEnd(node, i === last ? selected.endOffset : node.length);
      const table = root.classList.contains('source-web') && node.parentElement.closest('table')?.getBoundingClientRect();
      for (const box of fragment.getClientRects()) {
        const rect = clipToTable(box, table);
        if (rect.width > 1 && rect.height > 1) rects.push(rect);
      }
    }
    return rects;
  }
  return { root, text, offset, range, textRects };
}

// Range 始终按文档顺序排列，即使鼠标从右页向左拖。只计算本页内的字符。
function pageSelection(page, index, range) {
  const from = index.root.contains(range.startContainer)
    ? index.offset(range.startContainer, range.startOffset)
    : 0;
  const to = index.root.contains(range.endContainer)
    ? index.offset(range.endContainer, range.endOffset)
    : index.text.length;
  const raw = index.text.slice(from, to);
  const text = raw.trim();
  if (!text) return null;
  const start = from + raw.length - raw.trimStart().length;
  return { index, text, position: { page, start, end: start + text.length } };
}

// OCR 原文中也可能有换行，分段点由第一段的 UTF-16 长度确定。
export function spreadParts(anchor) {
  const ranges = anchor?.pdfRanges;
  if (!Array.isArray(ranges) || ranges.length !== 2 || typeof anchor.text !== 'string') return null;
  const [left, right] = ranges;
  if (
    !left ||
    !right ||
    !Number.isSafeInteger(left.page) ||
    left.page < 1 ||
    left.page !== anchor.page ||
    !Number.isSafeInteger(right.page) ||
    right.page !== left.page + 1
  )
    return null;
  if (
    !ranges.every(
      ({ start, end }) =>
        Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) && start < end,
    )
  )
    return null;
  const split = left.end - left.start;
  if (
    anchor.text.length > selectionLimit ||
    anchor.text[split] !== '\n' ||
    anchor.text.length !== split + 1 + (right.end - right.start)
  )
    return null;
  const parts = [anchor.text.slice(0, split), anchor.text.slice(split + 1)];
  if (parts.some((text) => text.trim() !== text || !text.isWellFormed())) return null;
  return parts;
}

function spreadSelection(touched, range, selected, scroll) {
  const parts = touched.map(([page, index]) => pageSelection(page, index, range)).filter(Boolean);
  if (!parts.length) return null;
  const text = parts.map((part) => part.text).join('\n');
  if (text.length > selectionLimit) return { error: '跨页选文超过 4000 字，请缩短选区。' };
  const { index, position } = parts[0];
  const { page, start, end } = position;
  const anchor = { page, text, scroll };
  if (parts.length === 1) {
    Object.assign(anchor, {
      start,
      end,
      sourcePrefix: index.text.slice(Math.max(0, start - 380), start),
      sourceSuffix: index.text.slice(end, end + 380),
    });
  } else {
    anchor.pdfRanges = parts.map((part) => part.position);
    if (!spreadParts(anchor)) return { error: '请在当前相邻两页内选取连续原文。' };
  }
  // 跨页的 DOM Range 包含整张画布。只使用逐页文字框，优先把气泡贴在松手处。
  const rects = parts.flatMap(({ index, position }) =>
    index.textRects(index.range(position.start, position.end)),
  );
  const backward = selected.focusNode === range.startContainer && selected.focusOffset === range.startOffset;
  if (backward) {
    rects.reverse();
    // 反向选择时，一行可能只对应一个长 span，气泡应跟随行首的字。
    const first = String.fromCodePoint(text.codePointAt(0));
    rects.push(...index.textRects(index.range(start, start + first.length)));
  }
  return { anchor, rects, backward };
}

function legacyRanges(index, quote) {
  const needle = compact(quote);
  if (!needle) return [];
  const exact = index.text;
  const folded = compact(exact);
  const matches = [];
  for (let start = folded.indexOf(needle); start >= 0; start = folded.indexOf(needle, start + needle.length)) {
    matches.push({ start, end: start + needle.length });
    if (matches.length === 80) break;
  }
  if (!matches.length) return [];
  let at = 0;
  let rawStart;
  let match = matches.shift();
  const ranges = [];
  for (const chunk of exact.matchAll(/\S+/gu)) {
    const end = at + chunk[0].length;
    while (match && match.start < end) {
      rawStart ??= chunk.index + match.start - at;
      if (match.end > end) break;
      ranges.push(index.range(rawStart, chunk.index + match.end - at));
      rawStart = undefined;
      match = matches.shift();
    }
    if (!match) break;
    at = end;
  }
  return ranges.filter(Boolean);
}

const foldCitation = value => value.normalize('NFKC').replace(/\s+/gu, '');

/** PDF 的换行和字形可能在提取文本与渲染字层中不同。将匹配位置映射回 DOM。 */
function citationRange(index, anchor) {
  const fold = anchor.pilotCitation ? foldPilotCitation : foldCitation;
  const quote = fold(anchor.text);
  if (!quote) return null;
  const before = fold(anchor.sourcePrefix || '');
  const after = fold(anchor.sourceSuffix || '');
  const starts = [];
  const ends = [];
  let text = '';
  let raw = 0;
  for (const char of index.text) {
    const folded = fold(char);
    text += folded;
    for (let i = 0; i < folded.length; i += 1) {
      starts.push(raw);
      ends.push(raw + char.length);
    }
    raw += char.length;
  }
  let best;
  let tied = false;
  for (let start = text.indexOf(quote); start >= 0; start = text.indexOf(quote, start + 1)) {
    const end = start + quote.length;
    const score = Number(Boolean(before) && text.slice(Math.max(0, start - before.length), start) === before) +
      Number(Boolean(after) && text.slice(end, end + after.length) === after);
    if (!best || score > best.score) {
      best = { start, end, score };
      tied = false;
    } else if (score === best.score) {
      tied = true;
    }
  }
  return best && !tied ? index.range(starts[best.start], ends[best.end - 1]) : null;
}

export function createReadingMarks({
  body, pane, layer, onOpen, onSelection, onCrossPage, getPager = () => null,
  getPersonal = () => [], onPersonal, onSave,
}) {
  const discussion = window.readingAssistant.discussion;
  let documentId;
  // 连续正文以 null 作键。PDF 每张原页独立建索引，左右页即使有同一句也不会串页。
  const indexes = new Map();
  let records = [];
  let regions = [];
  let refreshRequest = 0;
  let frame;
  let live;
  let currentPage;
  let selecting = false;
  let crossing = false;
  let sentence = false;
  let manual = false;
  let keyboardSelecting = false;
  let suppressClick = false;

  function resolve(anchor) {
    const index = indexes.get(anchor?.page ?? null);
    if (!index || !anchor?.text) return null;
    if (body.classList.contains('source-web')) {
      const match = globalThis.ReadingArticle.locate(body, anchor);
      if (match) return match;
    }
    if (Number.isSafeInteger(anchor.sourceStart)) {
      if (body.classList.contains('source-epub') && Number.isSafeInteger(anchor.sourceEnd)) {
        const exact = index.range(anchor.sourceStart, anchor.sourceEnd);
        if (exact?.toString() === anchor.text) return exact;
      }
      return citationRange(index, anchor);
    }
    if (Number.isSafeInteger(anchor.start) && Number.isSafeInteger(anchor.end)) {
      const range = index.range(anchor.start, anchor.end);
      if (range && compact(range.toString()) === compact(anchor.text)) return range;
    }
    const ranges = legacyRanges(index, anchor.text);
    if (ranges.length < 2) return ranges[0] || null;
    const pager = getPager();
    if (pager) return pager.nearest(ranges, anchor.scroll);
    const approx = (anchor.scroll || 0) - pane.scrollTop + pane.getBoundingClientRect().top + pane.clientHeight / 2;
    return ranges.reduce((best, candidate) =>
      Math.abs(candidate.getBoundingClientRect().top - approx) < Math.abs(best.getBoundingClientRect().top - approx)
        ? candidate : best);
  }

  // 单页模式只绘制当前可见的一段。跨页位置失效时不能拿整段去某一页猜测匹配。
  function visibleRanges(anchor) {
    if (anchor?.pdfRanges === undefined) {
      const range = resolve(anchor);
      return range ? [{ page: anchor.page ?? null, range }] : [];
    }
    const parts = spreadParts(anchor);
    if (!parts) return [];
    const result = [];
    for (const [i, { page, start, end }] of anchor.pdfRanges.entries()) {
      const index = indexes.get(page);
      if (!index) continue;
      const outside = (i === 0 ? index.text.slice(end) : index.text.slice(0, start)).trim();
      if (outside && (i !== 0 || outside !== index.root.dataset.footer)) return [];
      const range = index.range(start, end);
      if (!range || range.toString() !== parts[i]) return [];
      result.push({ page, range });
    }
    return result;
  }

  function personalRanges(mark) {
    const result = [];
    for (const part of mark.parts) {
      const page = part.page ?? null;
      const index = indexes.get(page);
      if (!index) continue;
      const range = index.range(part.start, part.end);
      // 只认原版与精确位置，不能因一段校验失败而将同句的其他位置涂上颜色。
      if (!range || range.toString() !== part.text) return [];
      result.push({page, range});
    }
    return result;
  }

  /** 保持正文及 PDF 字层可选。标记由原文范围绘制，个人划线独立于旧讨论。 */
  function paint() {
    const origin = layer.getBoundingClientRect();
    const paged = Boolean(getPager());
    const buttons = [];
    const highlight = new Highlight();
    regions = [];
    function addMark(record, { page, range }, personal = false) {
      if (!personal) highlight.add(range);
      const rects = indexes.get(page).textRects(range);
      const seen = new Set();
      let first = true;
      for (const rect of rects) {
        if (paged && (rect.right <= origin.left || rect.left >= origin.right)) continue;
        const left = rect.left - origin.left;
        const top = rect.top - origin.top;
        const key = [left, top, rect.width, rect.height].map(Math.round).join(',');
        if (seen.has(key)) continue;
        seen.add(key);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'reading-mark';
        if (personal) {
          button.dataset.highlight = record.id;
          button.style.setProperty('--reading-color', record.hex);
          button.setAttribute('aria-label', '查看划线 ' + record.parts[0].text.slice(0, 90));
        } else {
          button.dataset.discussion = record.id;
          button.setAttribute('aria-label', '查看原文讨论：' + record.anchor.text.slice(0, 90));
        }
        if (page !== null) button.dataset.page = page;
        button.tabIndex = first ? 0 : -1;
        first = false;
        Object.assign(button.style, {
          left: left + 'px',
          top: top + 'px',
          width: rect.width + 'px',
          height: rect.height + 'px',
        });
        button.addEventListener('click', () => (personal ? onPersonal : onOpen)([record.id], button, page));
        regions.push({ left, top, width: rect.width, height: rect.height, id: record.id, button, page, personal });
        buttons.push(button);
      }
    }
    for (const record of records) {
      for (const part of visibleRanges(record.anchor)) addMark(record, part);
    }
    if (documentId) {
      for (const mark of getPersonal(documentId)) {
        for (const part of personalRanges(mark)) addMark(mark, part, true);
      }
    }
    CSS.highlights.set('reading-discussion', highlight);
    layer.replaceChildren(...buttons);
  }

  function schedulePaint() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      paint();
      if (live) updateSelection();
    });
  }

  function selection() {
    const selected = window.getSelection();
    if (!indexes.size || selected?.rangeCount !== 1 || selected.isCollapsed) return null;
    const range = selected.getRangeAt(0);
    if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return null;
    const touched = [...indexes].filter(([, index]) => range.intersectsNode(index.root));
    if (!touched.length) return null;
    if (touched.length > 1) return spreadSelection(touched, range, selected, pane.scrollTop);
    const [page, index] = touched[0];
    const raw = range.toString();
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const start = index.offset(range.startContainer, range.startOffset) + raw.length - raw.trimStart().length;
    // Mobile verifies a saved EPUB quote byte-for-byte against reader.txt.
    // Use the indexed range even when native selection omits painted indentation.
    const includesCode = body.classList.contains('source-epub') &&
      [...body.querySelectorAll('pre.epub-code')].some(code => range.intersectsNode(code));
    const displayed = includesCode ? trimmed : selected.toString().trim();
    if (page === null && Math.max(trimmed.length, displayed.length) > selectionLimit)
      return { error: '选文超过 4000 字，请缩短选区。' };
    const end = start + Math.min(selectionLimit, trimmed.length);
    const text =
      trimmed.length > selectionLimit
        ? trimmed.slice(0, selectionLimit)
        : displayed.slice(0, selectionLimit);
    const backward = selected.focusNode === range.startContainer && selected.focusOffset === range.startOffset;
    return {
      backward,
      anchor: {
        text,
        start,
        end,
        page,
        scroll: getPager()?.location.scroll ?? pane.scrollTop,
        sourcePrefix: index.text.slice(Math.max(0, start - 380), start),
        sourceSuffix: index.text.slice(end, end + 380),
      },
      range,
    };
  }

  function updateSelection() {
    if (selecting) return;
    const next = selection();
    live = next?.anchor;
    if (next?.error) {
      onSelection(null);
      if (!crossing) onCrossPage?.(next.error);
      crossing = true;
      return;
    }
    crossing = false;
    if (!next) return onSelection(null);
    const bounds = pane.getBoundingClientRect();
    const table =
      body.classList.contains('source-web') &&
      next.range.commonAncestorContainer.parentElement?.closest('table')?.getBoundingClientRect();
    const rects = next.rects ?? [...next.range.getClientRects()].map((rect) => clipToTable(rect, table));
    if (next.backward && !next.rects) rects.reverse();
    const line = rects.findLast(
      (rect) =>
        rect.width > 1 &&
        rect.height > 1 &&
        rect.bottom > bounds.top &&
        rect.top < bounds.bottom &&
        rect.right > bounds.left &&
        rect.left < bounds.right,
    );
    onSelection(line ? { line, bounds, anchor: next.anchor, backward: next.backward } : null);
  }

  function hits(event) {
    if (layer.closest('.spread-moving')) return [];
    const bounds = layer.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    return regions.filter(rect => x >= rect.left && x <= rect.left + rect.width &&
      y >= rect.top && y <= rect.top + rect.height);
  }

  pane.addEventListener('click', event => {
    if (event.detail === 0 || window.getSelection()?.isCollapsed === false || getPager()?.continuation?.active) return;
    let matching = hits(event);
    if (!matching.length) return;
    event.preventDefault();
    event.stopPropagation();
    const personal = matching.some(rect => rect.personal);
    if (personal) matching = matching.filter(rect => rect.personal);
    const open = personal ? onPersonal : onOpen;
    open([...new Set(matching.map(rect => rect.id))], matching[0].button, matching[0].page);
  }, true);
  pane.addEventListener('pointermove', event => {
    if (event.buttons) return;
    pane.classList.toggle('mark-hover', hits(event).length > 0);
  });
  pane.addEventListener('pointerleave', () => pane.classList.remove('mark-hover'));
  // 只有读者结束手势才写入，重排、对照或程序恢复选区均不能新建划线。
  // Option 拖动保留手动选区动作，用于辅助续选。
  window.addEventListener('pointerdown', () => { suppressClick = false; }, true);
  window.addEventListener('click', event => {
    if (!suppressClick || !event.detail) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  body.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    keyboardSelecting = false;
    selecting = true;
    sentence = false;
    manual = event.altKey;
    crossing = false;
    live = undefined;
    onSelection(null);
  });
  body.addEventListener('mousedown', event => { sentence = event.detail === 2; });
  function commitSelection() {
    const selected = window.getSelection();
    if (!selected || selected.rangeCount !== 1 || selected.isCollapsed || !documentId || pane.inert) return false;
    const range = selected.getRangeAt(0);
    if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return false;
    const parts = [];
    for (const [page, index] of indexes) {
      if (!range.intersectsNode(index.root)) continue;
      const part = pageSelection(page, index, range);
      if (!part) continue;
      let {start, end} = part.position;
      if (sentence) {
        // 用完整正文范围扩到句界，避免跨行与内嵌强调拆句。
        const segmenter = new Intl.Segmenter('zh-CN', {granularity: 'sentence'});
        const piece = segmenter.segment(index.text).containing(start);
        start = piece.index + piece.segment.length - piece.segment.trimStart().length;
        end = piece.index + piece.segment.trimEnd().length;
      }
      parts.push({page, start, end, text: index.text.slice(start, end)});
    }
    if (!parts.length) return false;
    selected.removeAllRanges();
    live = undefined;
    onSelection(null);
    onSave(parts);
    return true;
  }
  function finishSelection() {
    if (!selecting) return;
    selecting = false;
    keyboardSelecting = false;
    if (onSave && !manual && commitSelection()) {
      suppressClick = true;
      return;
    }
    updateSelection();
  }
  function cancelSelection() {
    if (!selecting) return;
    selecting = false;
    keyboardSelecting = false;
    window.getSelection()?.removeAllRanges();
    onSelection(null);
  }
  window.addEventListener('pointerup', finishSelection);
  window.addEventListener('pointercancel', cancelSelection);
  window.addEventListener('blur', cancelSelection);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') cancelSelection();
    if (!onSave || selecting || !event.shiftKey || event.isComposing ||
        !/^(ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End)$/u.test(event.key) ||
        event.target.closest?.('textarea,input,[contenteditable]') ||
        !body.contains(window.getSelection()?.anchorNode)) return;
    sentence = manual = false;
    keyboardSelecting = selecting = true;
    onSelection(null);
  });
  window.addEventListener('keyup', event => {
    if (keyboardSelecting && event.key === 'Shift') finishSelection();
  });
  document.addEventListener('selectionchange', updateSelection);
  pane.addEventListener('scroll', () => { if (live) updateSelection(); }, { passive: true });
  new ResizeObserver(schedulePaint).observe(body);
  body.addEventListener('load', schedulePaint, true);

  return {
    reflow: schedulePaint,
    flowIndex: () => indexes.get(null),
    pdfIndex: (page) => indexes.get(page),
    setContext(id, shownPage = null, ready = true) {
      currentPage = shownPage;
      CSS.highlights.delete('reading-preview');
      CSS.highlights.delete('reading-citation');
      if (id !== documentId) {
        cancelSelection();
        documentId = id;
        records = [];
        refreshRequest += 1;
      }
      live = undefined;
      crossing = false;
      indexes.clear();
      if (id && ready) {
        if (shownPage === null) indexes.set(null, textIndex(body));
        else {
          for (const surface of body.querySelectorAll('.pdf-page[data-page]')) {
            const page = Number(surface.dataset.page);
            if (Number.isSafeInteger(page) && page > 0) indexes.set(page, textIndex(surface));
          }
        }
      }
      onSelection(null);
      schedulePaint();
    },
    async refresh(id) {
      if (id !== documentId) return;
      const request = ++refreshRequest;
      const saved = await discussion.list(id);
      if (request !== refreshRequest) return;
      records = saved.filter((record) => (record.turns || record.anchor.highlighted) && record.anchor.text);
      schedulePaint();
    },
    matches(saved, wanted) {
      if (wanted.scope === 'document') return saved.scope === 'document';
      if (saved.pdfRanges !== undefined || wanted.pdfRanges !== undefined) {
        if (!spreadParts(saved) || !spreadParts(wanted)) return false;
        return (
          saved.text === wanted.text &&
          saved.pdfRanges.every(({ page, start, end }, i) => {
            const other = wanted.pdfRanges[i];
            return page === other.page && start === other.start && end === other.end;
          })
        );
      }
      if ((saved.page ?? null) !== wanted.page || compact(saved.text) !== compact(wanted.text)) return false;
      if (Number.isSafeInteger(saved.start)) return saved.start === wanted.start && saved.end === wanted.end;
      const range = resolve(saved);
      return (
        range &&
        indexes.get(wanted.page ?? null).offset(range.startContainer, range.startOffset) === wanted.start
      );
    },
    navigatorAnchor() {
      return live;
    },
    manualParts(anchor) {
      if (!manual || !onSave) return;
      if (anchor.pdfRanges) {
        const texts = spreadParts(anchor);
        return anchor.pdfRanges.map((part, i) => ({...part, text:texts[i]}));
      }
      const {page, start, end} = anchor;
      return [{page, start, end, text:indexes.get(page).text.slice(start, end)}];
    },
    revealPersonal(mark) {
      if (mark.sourceId !== documentId || !personalRanges(mark).length) return false;
      const [first] = mark.parts;
      return this.reveal(first);
    },
    preview(anchor) {
      CSS.highlights.delete('reading-preview');
      const ranges = visibleRanges(anchor);
      if (!ranges.length) return null;
      // 输入框取得焦点后仍能对照临时选区。已保存的划线和引用优先显示。
      const highlight = new Highlight(...ranges.map((part) => part.range));
      highlight.priority = -1;
      CSS.highlights.set('reading-preview', highlight);
      return ranges[0].range;
    },
    reveal(anchor) {
      const pager = getPager();
      const saved = anchor.discussionId && records.find((record) => record.id === anchor.discussionId);
      if (pager) {
        const range = resolve(saved?.anchor || anchor);
        if (!range || !pager.reveal(range)) return false;
        if (Number.isSafeInteger(anchor.sourceStart))
          CSS.highlights.set('reading-citation', new Highlight(range));
        cancelAnimationFrame(frame);
        paint();
        const mark = saved && [...layer.children].find((node) => node.dataset.discussion === saved.id);
        (mark || pane).focus({ preventScroll: true });
        return true;
      }
      // 从并排版面返回原文时，按钮可能还在等待下一帧的重排。
      if (anchor.discussionId) paint();
      const ranges = visibleRanges(saved?.anchor || anchor);
      const target = ranges.find((part) => part.page === currentPage) || ranges[0];
      if (!target) return false;
      const mark =
        anchor.discussionId &&
        [...layer.children].find(
          (node) =>
            node.dataset.discussion === anchor.discussionId &&
            (target.page === null || Number(node.dataset.page) === target.page),
        );
      if (mark) {
        mark.scrollIntoView({ block: 'center', inline: 'nearest' });
        mark.focus({ preventScroll: true });
        return true;
      }
      const { range } = target;
      if (Number.isSafeInteger(anchor.sourceStart) || anchor.pdfRanges)
        CSS.highlights.set('reading-citation', new Highlight(...ranges.map((part) => part.range)));
      const rect = range.getClientRects()[0] || range.getBoundingClientRect();
      const bounds = pane.getBoundingClientRect();
      pane.scrollTop += rect.top - bounds.top - pane.clientHeight / 2;
      if (rect.left < bounds.left || rect.right > bounds.left + pane.clientWidth) {
        pane.scrollLeft +=
          rect.left - bounds.left + (Math.min(rect.width, pane.clientWidth) - pane.clientWidth) / 2;
      }
      pane.focus({ preventScroll: true });
      return true;
    },
  };
}
