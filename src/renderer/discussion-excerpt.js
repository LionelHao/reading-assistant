import { bindSource, unbindSource } from './highlights/sources.js';
import { spreadParts } from './reading-marks.js';

export function pageLabel(anchor) {
  const page = anchor?.page;
  if (!page) return '';
  const ranges = anchor.pdfRanges;
  const pair =
    Array.isArray(ranges) && ranges.length === 2 && ranges[0]?.page === page && ranges[1]?.page === page + 1;
  return '第 ' + (pair ? page + '–' + (page + 1) : page) + ' 页';
}

// 旧讨论的双页摘录以换行拼接，坐标相对于 PDF 字层。无位置信息的旧摘录仍仅供复制。
export function excerptMapping(anchor, offsets) {
  if (!anchor?.text || (anchor.page && !offsets)) return;
  const segments = [];
  if (anchor.pdfRanges !== undefined) {
    const texts = spreadParts(anchor);
    if (!texts) return;
    for (const [i, part] of anchor.pdfRanges.entries())
      segments.push({ ...part, local: i ? texts[0].length + 1 : 0, text: texts[i] });
  } else {
    const { start, end, page, text } = anchor;
    if (!Number.isSafeInteger(start) || start < 0 || end !== start + text.length) return;
    segments.push({ start, end, page: page ?? null, text, local: 0 });
  }
  if (offsets && segments.some((segment) => !offsets.fromLayer(segment))) return;
  return {
    toSource(part) {
      const parts = [];
      for (const segment of segments) {
        const from = Math.max(0, part.start - segment.local);
        const to = Math.min(segment.text.length, part.end - segment.local);
        if (from >= to) continue;
        const text = segment.text.slice(from, to);
        if (!text.trim()) continue;
        const portion = { page: segment.page, start: segment.start + from, end: segment.start + to, text };
        const original = offsets ? offsets.fromLayer(portion) : portion;
        if (!original) return;
        parts.push(original);
      }
      return parts;
    },
    toDisplay(mark) {
      const parts = offsets ? offsets.toLayer(mark)?.parts || [] : mark.parts;
      const visible = [];
      for (const segment of segments) {
        for (const part of parts) {
          if ((part.page ?? null) !== segment.page) continue;
          const from = Math.max(part.start, segment.start);
          const to = Math.min(part.end, segment.end);
          if (from >= to) continue;
          const start = segment.local + from - segment.start;
          const text = part.text.slice(from - part.start, to - part.start);
          if (anchor.text.startsWith(text, start)) visible.push({ text, start, end: start + text.length });
        }
      }
      return visible;
    },
  };
}

/** 只展示当前讨论已有的原话。翻页、检索、回写和原文定位均由原面板负责。 */
export function createDiscussionExcerpt(getBook, origin, getBookOffsets) {
  const byId = (id) => document.getElementById(id);
  const preview = byId('excerpt-preview');
  const quote = byId('discussion-anchor');
  const count = byId('excerpt-length');
  const view = byId('view-excerpt');
  const dialog = byId('excerpt-dialog');
  const sheet = byId('excerpt-sheet');
  const smaller = byId('excerpt-smaller');
  const larger = byId('excerpt-larger');
  let owner;
  let page;
  let position;
  let mapping;
  let size = 22;

  function register(node) {
    const book = owner && getBook(owner);
    if (book && mapping) bindSource(node, { kind: 'book', sourceId: owner, title: book.title }, mapping);
    else unbindSource(node);
  }

  function measure() {
    if (preview.hidden) return;
    const label = quote.scrollHeight > quote.clientHeight + 1 ? '查看全部' : '放大阅读';
    if (view.textContent !== label) view.textContent = label;
  }
  if (window.ResizeObserver) new window.ResizeObserver(measure).observe(quote);

  function scale(delta) {
    const ratio = sheet.scrollTop / Math.max(1, sheet.scrollHeight - sheet.clientHeight);
    size = Math.min(32, Math.max(18, size + delta));
    sheet.style.fontSize = size + 'px';
    byId('excerpt-size').value = size + ' px';
    smaller.disabled = size <= 18;
    larger.disabled = size >= 32;
    sheet.scrollTop = ratio * (sheet.scrollHeight - sheet.clientHeight);
  }

  preview.addEventListener('click', (event) => {
    if (
      preview.hidden ||
      dialog.open ||
      (!view.contains(event.target) && !window.getSelection()?.isCollapsed)
    )
      return;
    const book = getBook(owner);
    byId('excerpt-book').textContent = book?.title || '选区讨论';
    byId('excerpt-credit').textContent = [book?.byline, count.textContent].filter(Boolean).join('　·　');
    byId('excerpt-body').textContent = quote.textContent;
    register(byId('excerpt-body'));
    view.focus({ preventScroll: true });
    dialog.showModal();
    sheet.scrollTop = 0;
    scale(0);
  });
  smaller.addEventListener('click', () => scale(-2));
  larger.addEventListener('click', () => scale(2));
  byId('excerpt-close').addEventListener('click', () => dialog.close());
  byId('excerpt-done').addEventListener('click', () => dialog.close());
  byId('excerpt-origin').addEventListener('click', () => {
    dialog.close();
    origin.click();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      unbindSource(byId('excerpt-body'));
      byId('excerpt-body').textContent = '';
    }
  });

  // 流式更新不重置选文字号、滚动或焦点。
  return (session) => {
    const text = session?.anchor.text || '';
    const label = pageLabel(session?.anchor);
    const key = JSON.stringify([session?.anchor.start, session?.anchor.end, session?.anchor.pdfRanges]);
    if (owner === session?.document && page === label && quote.textContent === text && position === key)
      return;
    if (dialog.open) dialog.close();
    owner = session?.document;
    position = key;
    mapping = owner && excerptMapping(session.anchor, getBookOffsets?.(owner));
    page = label;
    preview.hidden = quote.hidden = !text;
    quote.textContent = text;
    register(quote);
    count.textContent = (page ? page + ' · ' : '') + Array.from(text.replace(/\s/gu, '')).length + ' 字';
    measure();
  };
}
