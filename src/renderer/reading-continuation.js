import { button, element } from './reflection-fields.js';
import { selectionLimit } from './reading-marks.js';

export function createPdfContinuation({ marks, canTurn, ...options }) {
  function canStart(anchor) {
    if (anchor.pdfRanges || !canTurn(anchor.page)) return false;
    const index = marks.pdfIndex(anchor.page);
    if (!index || !anchor.end) return false;
    const last = index.text.trimEnd().length;
    if (anchor.end === last) return true;
    const rest = index.text.slice(anchor.end).trim();
    if (!rest || rest !== index.root.dataset.footer) return false;
    const page = index.root.getBoundingClientRect();
    const line = index.range(anchor.end - 1, anchor.end).getBoundingClientRect();
    const number = index.range(last - rest.length, last).getBoundingClientRect();
    return number.top > page.top + page.height * 0.86 && number.top > line.bottom + line.height / 2;
  }

  return createContinuation({
    ...options,
    prepare(anchor) {
      if (!canStart(anchor)) return;
      const { page, start, end, scroll } = anchor;
      const text = marks.pdfIndex(page).text.slice(start, end);
      return { page, next: page + 1, start, end, scroll, length: text.length + 1, text };
    },
    target({ next }) {
      const index = marks.pdfIndex(next);
      if (index) return { index, from: index.text.search(/\S/u), surface: index.root };
    },
    accepts(index, point) {
      const hit = point.offsetNode.parentElement;
      return hit.closest('.textLayer span') && hit.getBoundingClientRect();
    },
    anchor({ first, next, from, end, index }) {
      const { page, start, scroll, text } = first;
      return {
        page,
        scroll,
        text: text + '\n' + index.text.slice(from, end),
        pdfRanges: [
          { page, start, end: first.end },
          { page: next, start: from, end },
        ],
      };
    },
  });
}

// 翻页会替换 PDF 文字层。翻页前保留选文的值，翻页后再取得新页的索引。
export function createContinuation({
  pane,
  paper,
  footer,
  signal,
  prepare,
  target,
  accepts,
  anchor: savedAnchor,
  turn,
  cancelTurn,
  save,
  feedback,
}) {
  const bar = element('div', 'pdf-continuation');
  const hint = element('span');
  hint.setAttribute('role', 'status');
  const cancel = button('取消', clear);
  cancel.id = 'cancel-continuation';
  cancel.title = '取消跨页划线 (Esc)';
  const finish = button('完成', commit, 'primary');
  finish.id = 'finish-selection';
  const caret = element('span');
  caret.id = 'pdf-continuation-caret';
  caret.setAttribute('aria-hidden', 'true');
  bar.append(hint, cancel);
  footer.append(bar);
  paper.append(finish);
  bar.hidden = finish.hidden = true;
  let draft;
  let timer;

  function canStart(anchor) {
    return !draft && !pane.inert && Boolean(prepare(anchor));
  }

  function clear() {
    if (!draft) return;
    const turning = !draft.index;
    draft = undefined;
    if (turning) cancelTurn();
    clearTimeout(timer);
    CSS.highlights.delete('pdf-continuation');
    caret.remove();
    bar.hidden = finish.hidden = true;
    finish.disabled = cancel.disabled = false;
  }

  async function start(anchor) {
    if (draft || pane.inert) return;
    const first = prepare(anchor);
    if (!first) return;
    if (first.length >= selectionLimit) return feedback('跨页选文超过 4000 字，请缩短选区。', true);
    const { next } = first;
    const state = { first, next };
    draft = state;
    window.getSelection().removeAllRanges();
    bar.hidden = false;
    hint.textContent = '正在翻到第 ' + next + ' 页…';
    try {
      const ready = await turn(next);
      if (draft !== state) return;
      const destination = ready && target(first);
      if (!destination || destination.from < 0) {
        clear();
        feedback(ready ? '下一页没有可选文字，未保存划线。' : '翻页失败，未保存划线。', true);
        return;
      }
      const { index, from, surface } = destination;
      state.surface = surface;
      const head = index.range(from, from + 1);
      state.index = index;
      state.from = state.end = from;
      state.head = head;
      hint.textContent = '从第 ' + next + ' 页开头向右移动或拖选';
      surface.append(caret);
      placeCaret(head.getBoundingClientRect(), false);
      if (surface !== paper) caret.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      pane.focus({ preventScroll: true });
      window.getSelection().collapse(head.startContainer, head.startOffset);
    } catch (error) {
      if (draft !== state) return;
      clear();
      feedback(error.message, true);
    }
  }

  function placeCaret(rect, tail) {
    const box = draft.surface.getBoundingClientRect();
    caret.style.left = (tail ? rect.right : rect.left) - box.left + 'px';
    caret.style.top = rect.top - box.top + 'px';
    caret.style.height = Math.max(14, rect.height) + 'px';
    caret.classList.toggle('at-end', tail);
  }

  function placeFinish() {
    const box = paper.getBoundingClientRect();
    const rect = caret.getBoundingClientRect();
    const x = Math.max(4, Math.min(box.width - finish.offsetWidth - 4, rect.left - box.left + 10));
    const { index, end } = draft;
    const next = index.range(end, end + 1)?.getBoundingClientRect();
    const beside = box.left + x >= rect.right + 4 && (!next || next.top >= rect.bottom);
    const y = beside
      ? (rect.top + rect.bottom - finish.offsetHeight) / 2 - box.top
      : rect.bottom + 12 + finish.offsetHeight < box.bottom
        ? rect.bottom - box.top + 10
        : rect.top - box.top - finish.offsetHeight - 6;
    finish.style.left = x + 'px';
    finish.style.top = Math.max(4, y) + 'px';
  }

  function settle() {
    clearTimeout(timer);
    if (!draft?.index || draft.pointer !== undefined || !draft.range) return;
    draft.frozen = true;
    if (draft.tooLong) return;
    finish.hidden = false;
    placeFinish();
  }

  function extend(event) {
    const { index, from, head, first, next } = draft;
    const { clientX: x, clientY: y } = event;
    // 空白处的浏览器插入点可能指向完全不同的一行。
    const point = document.caretPositionFromPoint(x, y);
    if (!point || !index.root.contains(point.offsetNode) || point.offsetNode.nodeType !== Node.TEXT_NODE)
      return;
    const box = accepts(index, point, event, next);
    if (!box) return;
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) return;
    // 翻页时鼠标通常仍在上一屏右下角。移到首行才开始跟随，按下则允许直接指定任一行。
    if (!draft.tracking) {
      const rect = head.getBoundingClientRect();
      if (y < rect.top || y > rect.bottom) return;
      draft.tracking = true;
    }
    const at = index.offset(point.offsetNode, point.offset);
    const end = from + index.text.slice(from, at).trimEnd().length;
    if (end === draft.end && event.type !== 'pointerdown') return;
    draft.end = end;
    draft.range = index.range(from, end);
    finish.hidden = true;
    clearTimeout(timer);
    if (!draft.range) {
      placeCaret(head.getBoundingClientRect(), false);
      CSS.highlights.delete('pdf-continuation');
      hint.textContent = '从第 ' + next + ' 页开头向右移动或拖选';
      return;
    }
    CSS.highlights.set('pdf-continuation', new Highlight(draft.range));
    placeCaret(index.range(end - 1, end).getBoundingClientRect(), true);
    const length = first.length + end - from;
    draft.tooLong = length > selectionLimit;
    hint.textContent = draft.tooLong
      ? '超过 4000 字，请缩短选区'
      : '第 ' + first.page + '–' + next + ' 页 · 拖动可调整终点';
  }

  async function commit() {
    const state = draft;
    if (!state?.range || state.tooLong || finish.hidden || finish.disabled) return;
    finish.disabled = cancel.disabled = true;
    try {
      await save(savedAnchor(state));
      if (draft === state) clear();
    } catch (error) {
      if (draft !== state) return;
      finish.disabled = cancel.disabled = false;
      feedback(error.message, true);
    }
  }

  const capture = { capture: true, signal };
  pane.addEventListener(
    'pointerdown',
    (event) => {
      if (!draft || event.button !== 0 || event.target === finish || bar.contains(event.target)) return;
      if (event.target.closest('.spread-edge')) {
        clear();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!draft.index?.root.contains(event.target) || finish.disabled) return;
      draft.pointer = event.pointerId;
      draft.tracking = true;
      draft.frozen = false;
      if (event.isTrusted) pane.setPointerCapture(event.pointerId);
      extend(event);
    },
    capture,
  );
  pane.addEventListener(
    'pointermove',
    (event) => {
      if (!draft?.index || draft.frozen || finish.disabled) return;
      if (draft.pointer !== undefined && draft.pointer !== event.pointerId) return;
      extend(event);
      // 以最后一次移动为准，慢移或跨过行间留白时不会提前冻结。
      if (draft.range && draft.pointer === undefined) {
        clearTimeout(timer);
        timer = setTimeout(settle, 350);
      }
    },
    capture,
  );
  window.addEventListener(
    'pointerup',
    (event) => {
      if (!draft || draft.pointer !== event.pointerId) return;
      extend(event);
      draft.pointer = undefined;
      settle();
    },
    capture,
  );
  // 阻止鼠标松开时命中已有划线或页边翻页区域。
  document.addEventListener(
    'click',
    (event) => {
      if (draft && pane.contains(event.target) && event.target !== finish && !bar.contains(event.target)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    capture,
  );
  pane.addEventListener(
    'scroll',
    () => {
      if (!finish.hidden) placeFinish();
    },
    { signal },
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (draft && event.key === 'Escape' && !event.isComposing && !cancel.disabled) {
        event.preventDefault();
        clear();
      }
    },
    capture,
  );
  window.addEventListener(
    'pointercancel',
    () => {
      if (draft?.pointer !== undefined) clear();
    },
    { signal },
  );
  window.addEventListener(
    'blur',
    () => {
      if (draft?.pointer !== undefined) clear();
      else settle();
    },
    { signal },
  );
  signal.addEventListener('abort', clear, { once: true });
  return {
    canStart,
    start,
    clear,
    get active() {
      return Boolean(draft);
    },
  };
}
