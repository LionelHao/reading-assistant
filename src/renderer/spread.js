import { element } from './reflection-fields.js';
import { indexSpread, spreadMetrics, spreadStart, spreadTable } from './spread-position.js';
import { bindSpreadInput } from './spread-input.js';
import { preferences, spreadControls } from './spread-controls.js';
import { createFlowContinuation } from './flow-continuation.js';
import { createMotion } from './spread-motion.js';
import { bindReadingEdge } from './reading-edge.js';

function edge(direction, label, icon) {
  const node = element('button', 'spread-edge spread-' + direction + ' ui-icon-' + icon);
  node.type = 'button';
  node.title = label;
  node.setAttribute('aria-label', label);
  return node;
}

export function mountSpread({
  host,
  flow,
  body,
  toolbar,
  chapterControl,
  marksLayer,
  selectionTools,
  anchor,
  legacy,
  onRender,
  onChange,
}) {
  if (!host.clientWidth || !host.clientHeight) return null;
  const controller = new AbortController();
  const { signal } = controller;
  const index = indexSpread(body);
  const extent = Math.max(0, host.scrollHeight - host.clientHeight);
  const valid = Number.isSafeInteger(anchor) && anchor >= 0 && anchor <= index.length;
  let position = valid ? anchor : 0;
  if (!valid && legacy?.scroll > 0 && extent) {
    // 旧书架保存的是原单栏的像素。首次分栏前按原排版找到同一句。
    const top = host.getBoundingClientRect().top + Math.min(extent, legacy.scroll) - host.scrollTop;
    position = index.firstWhere((box) => box && box.bottom > top);
  } else if (!valid && legacy?.scroll == null && Number.isFinite(legacy?.progress)) {
    position = Math.round((index.length * Math.max(0, Math.min(100, legacy.progress))) / 100);
  }
  const stage = element('div', 'spread-stage');
  const previous = edge('prev', '向前翻（←）', 'previous-page');
  const next = edge('next', '向后翻（→）', 'next-page');
  const paper = element('div', 'spread-paper');
  const viewport = element('div', 'spread-viewport');
  const folio = element('div', 'spread-folio');
  folio.setAttribute('aria-hidden', 'true');
  host.scrollTop = 0;
  host.classList.add('spread-host');
  flow.classList.add('spread-flow');
  flow.before(stage);
  stage.append(previous, paper, next);
  paper.append(viewport);
  viewport.append(flow, folio);
  if (marksLayer) paper.append(marksLayer);

  let metrics,
    start = 0,
    pages = 1,
    motion;
  // 只有翻转要为正反面额外排版两次，避免复制超长文档。
  const allowFold = index.length <= 500000;
  const controls = spreadControls({
    host,
    toolbar,
    body,
    chapterControl,
    signal,
    layout,
    jump: reveal,
    allowFold,
  });
  function turnSelection(direction) {
    return new Promise((resolve) => {
      if (begin(direction, resolve)) motion.finish(true);
      else resolve(false);
    });
  }
  bindReadingEdge({
    body,
    paper,
    signal,
    boundary(direction) {
      const threshold = direction > 0 ? start + metrics.columns : start;
      return index.textBoundary((box) => box && pageOf(box) >= threshold, direction > 0);
    },
    canTurn: (direction) =>
      !motion && !continuation?.active && (direction > 0 ? start + metrics.columns < pages : start > 0),
    turn: turnSelection,
  });
  const continuation =
    selectionTools &&
    createFlowContinuation({
      ...selectionTools,
      pane: host,
      paper,
      footer: controls.footer,
      signal,
      pageOf,
      lastPage: () => (!motion && start + metrics.columns < pages ? start + metrics.columns : null),
      turn: () => turnSelection(1),
      cancelTurn: () => motion?.stop(),
    });
  const chapterOffsets = controls.headings.map((h) => index.offsetOf(h));
  const cancelDrag = bindSpreadInput({
    host,
    paper,
    previous,
    next,
    signal,
    enabled: () =>
      !controls.open &&
      !host.closest('[inert]') &&
      !toolbar.inert &&
      !host.parentElement.querySelector('.discussion-expanded:not([hidden])') &&
      !document.querySelector('.model-panel[open]'),
    start: begin,
    move: (t) => motion?.move(t),
    finish: (commit) => motion?.finish(commit),
    turn: (direction) => {
      if (begin(direction)) motion.finish(true);
    },
    jump: (where) => go(where === 'first' ? 0 : pages - 1),
  });
  controls.seek.oninput = () => go(Number(controls.seek.value) * metrics.columns);

  function pageOf(rect) {
    if (!rect) return 0;
    const x = rect.left - flow.getBoundingClientRect().left;
    return Math.max(0, Math.floor((x + metrics.pad) / metrics.step));
  }
  function render(target, at) {
    const { columns, step } = metrics;
    start = spreadStart(target, pages, columns);
    flow.style.transform = 'translate3d(' + -start * step + 'px,0,0)';
    const left = flow.getBoundingClientRect().left + start * step - metrics.pad;
    position = at ?? (start === 0 ? 0 : index.firstWhere((box) => box && box.left >= left));
    const chapter = chapterOffsets.findLastIndex((value) => value !== null && value <= Math.max(1, position));
    previous.disabled = start === 0;
    next.disabled = start + columns >= pages;
    paper.dataset.start = start;
    paper.dataset.pages = pages;
    paper.dataset.columns = columns;
    controls.update({ ...metrics, start, pages, chapter });
    showFolio(start);
    onRender?.();
  }

  function showFolio(first) {
    folio.replaceChildren();
    for (let n = first; n < first + metrics.columns; n++) {
      folio.append(element('span', '', n < pages ? String(n + 1) : ''));
    }
  }

  function settle() {
    continuation?.clear();
    cancelDrag();
    motion?.stop();
  }
  function selection() {
    const selected = window.getSelection();
    if (!selected?.rangeCount || selected.isCollapsed) return;
    const range = selected.getRangeAt(0);
    if (body.contains(range.commonAncestorContainer)) return selected;
  }
  function go(target) {
    settle();
    if (spreadStart(target, pages, metrics.columns) === start) return;
    selection()?.removeAllRanges();
    render(target);
    onChange?.();
  }
  function begin(direction, onTurn) {
    if (!onTurn) continuation?.clear();
    motion?.stop();
    const to = spreadStart(start + direction * metrics.columns, pages, metrics.columns);
    if (to === start) return false;
    motion = createMotion({
      paper,
      flow,
      ...metrics,
      viewport,
      showFolio,
      from: start,
      to,
      effect: controls.effect,
      done(commit) {
        motion = null;
        if (commit) {
          render(to);
          onChange?.();
        }
        onTurn?.(commit);
      },
    });
    return true;
  }

  function layout(at) {
    if (signal.aborted || !host.clientWidth || !host.clientHeight) return;
    settle();
    const selected = at == null ? selection()?.getRangeAt(0) : null;
    if (selected) at = index.offsetOf(selected);
    at ??= position;
    metrics = spreadMetrics(host.clientWidth, preferences.size, preferences.double);
    const { width, pad, step } = metrics;
    host.style.setProperty('--spread-width', width + 'px');
    const height = paper.clientHeight;
    const top = Math.round(Math.max(12, Math.min(61, height * 0.065)));
    const bottom = Math.round(Math.max(29, Math.min(74, height * 0.085)));
    const values = {
      pad,
      top,
      bottom,
      measure: step - 2 * pad,
      height: Math.max(1, height - top - bottom),
      size: preferences.size,
    };
    for (const [key, value] of Object.entries(values))
      paper.style.setProperty('--spread-' + key, value + 'px');
    paper.style.setProperty('--spread-font', 'var(--' + preferences.font + ')');
    paper.style.setProperty('--spread-leading', preferences.leading);
    // 一栏的固定版心让 scrollWidth 能区分只有一页的短文与真正的双页。
    pages = 1 + Math.max(0, Math.ceil((flow.scrollWidth - flow.clientWidth - 1) / step));
    if (body.classList.contains('source-txt')) {
      const last = index.locate(index.length);
      if (last) pages = pageOf(last) + 1;
    }
    const target = pageOf(index.locate(at));
    render(target, at);
    if (selected) revealCell(selected);
  }
  function revealCell(target) {
    const table = spreadTable(target);
    if (!table) return;
    const rect = target.getClientRects()[0];
    if (!rect) return;
    // 只滚动表格，避免浏览器尝试用整页滚动来定位分栏里的引文。
    const bounds = table.getBoundingClientRect();
    if (rect.left < bounds.left || rect.right > bounds.right)
      table.scrollLeft += rect.left - bounds.left - table.clientWidth / 4;
    if (rect.top < bounds.top || rect.bottom > bounds.bottom)
      table.scrollTop += rect.top - bounds.top - table.clientHeight / 4;
    return bounds;
  }
  function reveal(target) {
    if (!target) return false;
    settle();
    const rect = revealCell(target) ?? target.getClientRects()[0];
    if (!rect) return false;
    if (controls.headings.includes(target)) selection()?.removeAllRanges();
    render(pageOf(rect), index.offsetOf(target));
    onChange?.();
    return true;
  }
  if (body.classList.contains('source-web')) {
    if (index.openingImage) {
      index.openingImage.classList.add('spread-opening-image');
      signal.addEventListener('abort', () => index.openingImage.classList.remove('spread-opening-image'));
    }
    // 通过 Tab 移到未显示的链接时，让焦点和当前幅保持一致。
    flow.addEventListener(
      'focusin',
      ({ target }) => {
        if (!target.matches('a[href]')) return;
        for (const rect of (spreadTable(target) ?? target).getClientRects()) {
          const page = pageOf(rect);
          if (page >= start && page < start + metrics.columns) return;
        }
        reveal(target);
      },
      { signal },
    );
    body.addEventListener('scroll', () => onRender?.(), { capture: true, signal });
  }
  layout();
  let lastWidth = host.clientWidth,
    lastHeight = host.clientHeight;
  const resize = new ResizeObserver(() => {
    if (lastWidth === host.clientWidth && lastHeight === host.clientHeight) return;
    lastWidth = host.clientWidth;
    lastHeight = host.clientHeight;
    layout();
  });
  resize.observe(host);
  document.fonts?.ready.then(() => {
    if (!signal.aborted) layout();
  });
  return {
    continuation,
    get anchor() {
      return position;
    },
    get location() {
      const last = spreadStart(pages - 1, pages, metrics.columns);
      const progress = last ? (start / last) * 100 : 100;
      return { textPosition: position, scroll: last ? Math.round((extent * progress) / 100) : 0, progress };
    },
    layout,
    reveal,
    settle,
    nearest(ranges, scroll) {
      const wanted = extent ? ((scroll || 0) / extent) * (pages - 1) : start;
      const distance = (range) => Math.abs(pageOf(range.getClientRects()[0]) - wanted);
      return ranges.reduce((best, range) => (distance(range) < distance(best) ? range : best));
    },
    destroy() {
      settle();
      controller.abort();
      resize.disconnect();
      host.classList.remove('spread-host');
      host.style.removeProperty('--spread-width');
      flow.classList.remove('spread-flow');
      flow.style.removeProperty('transform');
      if (marksLayer) flow.append(marksLayer);
      stage.replaceWith(flow);
    },
  };
}
