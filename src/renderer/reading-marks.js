import '../shared/article-dom.js';
import { foldPilotCitation } from '../shared/pilot-citation.js';

const compact = text => text.replace(/\s+/gu, '');
const discussion = window.readingAssistant.discussion;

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
      for (const rect of fragment.getClientRects()) {
        if (rect.width > 1 && rect.height > 1) rects.push(rect);
      }
    }
    return rects;
  }
  return { text, offset, range, textRects };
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

export function createReadingMarks({ body, pane, layer, onOpen, onSelection }) {
  let documentId;
  let page = null;
  let index;
  let records = [];
  let regions = [];
  let refreshRequest = 0;
  let frame;
  let live;
  let selecting = false;

  function resolve(anchor) {
    if (!index || !anchor?.text || (anchor.page ?? null) !== page) return null;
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
    const approx = (anchor.scroll || 0) - pane.scrollTop + pane.getBoundingClientRect().top + pane.clientHeight / 2;
    return ranges.reduce((best, candidate) =>
      Math.abs(candidate.getBoundingClientRect().top - approx) < Math.abs(best.getBoundingClientRect().top - approx)
        ? candidate : best);
  }

  /** 保持正文及 PDF 字层可选。标记由原文范围绘制，命中时才打开历史。 */
  function paint() {
    const origin = layer.getBoundingClientRect();
    const buttons = [];
    const highlight = new Highlight();
    regions = [];
    for (const record of records) {
      const range = resolve(record.anchor);
      if (!range) continue;
      highlight.add(range);
      const rects = index.textRects(range);
      const seen = new Set();
      let first = true;
      for (const rect of rects) {
        const left = rect.left - origin.left;
        const top = rect.top - origin.top;
        const key = [left, top, rect.width, rect.height].map(Math.round).join(',');
        if (seen.has(key)) continue;
        seen.add(key);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'reading-mark';
        button.dataset.discussion = record.id;
        button.setAttribute('aria-label', '查看原文讨论：' + record.anchor.text.slice(0, 90));
        button.tabIndex = first ? 0 : -1;
        first = false;
        Object.assign(button.style, { left: left + 'px', top: top + 'px',
          width: rect.width + 'px', height: rect.height + 'px' });
        button.addEventListener('click', () => onOpen([record.id], button));
        regions.push({ left, top, width: rect.width, height: rect.height, id: record.id, button });
        buttons.push(button);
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
    if (!index || !selected?.rangeCount || selected.isCollapsed) return null;
    const range = selected.getRangeAt(0);
    if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return null;
    const raw = range.toString();
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const start = index.offset(range.startContainer, range.startOffset) + raw.length - raw.trimStart().length;
    const end = start + Math.min(4000, trimmed.length);
    const text = trimmed.length > 4000 ? trimmed.slice(0, 4000) : selected.toString().trim().slice(0, 4000);
    return { anchor: { text, start, end, page, scroll: pane.scrollTop,
      sourcePrefix: index.text.slice(Math.max(0,start-380),start), sourceSuffix: index.text.slice(end,end+380) }, range };
  }

  function updateSelection() {
    if (selecting) return;
    const next = selection();
    live = next?.anchor;
    if (!next) return onSelection(null);
    const bounds = pane.getBoundingClientRect();
    const line = [...next.range.getClientRects()].findLast(rect =>
      rect.width > 1 && rect.bottom > bounds.top && rect.top < bounds.bottom);
    onSelection(line ? { line, bounds, anchor: next.anchor } : null);
  }

  function hits(event) {
    const bounds = layer.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    return regions.filter(rect => x >= rect.left && x <= rect.left + rect.width &&
      y >= rect.top && y <= rect.top + rect.height);
  }

  pane.addEventListener('click', event => {
    if (event.detail === 0 || window.getSelection()?.isCollapsed === false) return;
    const matching = hits(event);
    if (!matching.length) return;
    event.preventDefault();
    event.stopPropagation();
    onOpen([...new Set(matching.map(rect => rect.id))], matching[0].button);
  }, true);
  pane.addEventListener('pointermove', event => {
    if (event.buttons) return;
    pane.classList.toggle('mark-hover', hits(event).length > 0);
  });
  pane.addEventListener('pointerleave', () => pane.classList.remove('mark-hover'));
  // A floating action underneath the pointer can take the end of a drag outside the text layer.
  body.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    selecting = true;
    onSelection(null);
  });
  function finishSelection() {
    if (!selecting) return;
    selecting = false;
    updateSelection();
  }
  window.addEventListener('pointerup', finishSelection);
  window.addEventListener('pointercancel', finishSelection);
  window.addEventListener('blur', finishSelection);
  document.addEventListener('selectionchange', updateSelection);
  pane.addEventListener('scroll', () => { if (live) updateSelection(); }, { passive: true });
  new ResizeObserver(schedulePaint).observe(body);
  body.addEventListener('load', schedulePaint, true);

  return {
    setContext(id, shownPage = null, ready = true) {
      CSS.highlights.delete('reading-citation');
      if (id !== documentId) {
        documentId = id;
        records = [];
        refreshRequest += 1;
      }
      page = shownPage;
      live = undefined;
      index = id && ready ? textIndex(body) : null;
      onSelection(null);
      schedulePaint();
    },
    async refresh(id) {
      if (id !== documentId) return;
      const request = ++refreshRequest;
      const saved = await discussion.list(id);
      if (request !== refreshRequest) return;
      records = saved.filter(record => (record.turns || record.anchor.highlighted) && record.anchor.text);
      schedulePaint();
    },
    matches(saved, wanted) {
      if (wanted.scope === 'document') return saved.scope === 'document';
      if ((saved.page ?? null) !== wanted.page || compact(saved.text) !== compact(wanted.text)) return false;
      if (Number.isSafeInteger(saved.start)) return saved.start === wanted.start && saved.end === wanted.end;
      const range = resolve(saved);
      return range && index.offset(range.startContainer, range.startOffset) === wanted.start;
    },
    navigatorAnchor() { return live; },
    reveal(anchor) {
      const mark = anchor.discussionId && [...layer.children].find(node => node.dataset.discussion === anchor.discussionId);
      if (mark) {
        mark.scrollIntoView({ block: 'center' });
        mark.focus({ preventScroll: true });
        return true;
      }
      const range = resolve(anchor);
      if (!range) return false;
      if (Number.isSafeInteger(anchor.sourceStart)) CSS.highlights.set('reading-citation', new Highlight(range));
      const top = range.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      pane.scrollTop += top - pane.clientHeight / 2;
      pane.focus({ preventScroll: true });
      return true;
    },
  };
}
