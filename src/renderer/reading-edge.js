// 连续正文换幅时仍在同一棵 DOM 树里。PDF 则会替换画布和文字层，
// 只跨幅保留经过的原页文本和两个 UTF-16 位置，不持有旧画布。
export function selectedPages(texts, anchor, focus) {
  const reverse = anchor.page > focus.page || (anchor.page === focus.page && anchor.offset > focus.offset);
  const [a, b] = reverse ? [focus, anchor] : [anchor, focus];
  const parts = [];
  for (let page = a.page; page <= b.page; page++) {
    const source = texts.get(page);
    if (!source?.trim()) return null;
    const from = page === a.page ? a.offset : 0;
    const to = page === b.page ? b.offset : source.length;
    if (from < 0 || to > source.length || from > to) return null;
    const raw = source.slice(from, to);
    const text = raw.trim();
    if (!text) continue;
    const start = from + raw.length - raw.trimStart().length;
    parts.push({ page, start, end: start + text.length, text });
  }
  return parts;
}

function pdfSelection({ body, marks, feedback, save }, start) {
  const texts = new Map();
  function remember() {
    for (const node of body.querySelectorAll('.pdf-page[data-page]')) {
      const page = Number(node.dataset.page);
      const index = marks.pdfIndex(page);
      if (index) texts.set(page, index.text);
    }
  }
  function position(node, at) {
    const page = Number(node.parentElement?.closest('.pdf-page')?.dataset.page);
    const index = marks.pdfIndex(page);
    if (index?.root.contains(node)) return { page, offset: index.offset(node, at) };
  }
  const anchor = position(start.node, start.offset);
  if (!anchor) return;
  remember();
  let parts = [];
  let warned = false;
  function paint() {
    const highlight = new Highlight();
    for (const part of parts) {
      const index = marks.pdfIndex(part.page);
      if (!index || index.text.slice(part.start, part.end) !== part.text) continue;
      highlight.add(index.range(part.start, part.end));
    }
    CSS.highlights.set('pdf-continuation', highlight);
  }
  function extend(focus) {
    if (!focus) return;
    const next = selectedPages(texts, anchor, focus);
    if (!next) {
      if (!warned) feedback('这一页没有可选文字，划线停在上一个有效位置。');
      warned = true;
      return;
    }
    warned = false;
    parts = next;
    paint();
  }
  const selection = window.getSelection();
  extend(position(selection.focusNode, selection.focusOffset));
  selection.removeAllRanges();
  return {
    edge(direction) {
      const pages = [...body.querySelectorAll('.pdf-page[data-page]')];
      if (direction < 0) pages.reverse();
      for (const node of pages) {
        const page = Number(node.dataset.page);
        if (!texts.get(page)?.trim()) {
          // 可以回到起点所在的上一幅，但不能跳过空白页继续拼接。
          if ((page - anchor.page) * direction >= 0) {
            extend({ page, offset: 0 });
            return false;
          }
          continue;
        }
        // 回拖也必须收回到这一幅的近端，即使翻页后立即松手。
        if ((page - anchor.page) * direction >= 0 || node === pages.at(-1))
          extend({ page, offset: direction > 0 ? texts.get(page).length : 0 });
      }
      return true;
    },
    turned(direction) {
      remember();
      const first = body.querySelectorAll('.pdf-page[data-page]');
      const page = Number(first[direction > 0 ? 0 : first.length - 1]?.dataset.page);
      if (!texts.get(page)?.trim()) extend({ page, offset: 0 });
      else paint();
    },
    move(node, offset) {
      extend(position(node, offset));
    },
    finish(commit) {
      selection.removeAllRanges();
      CSS.highlights.delete('pdf-continuation');
      if (commit && parts.length) save(parts);
    },
  };
}

function flowSelection({ body, boundary }, start) {
  // 保留原生选区，写作预览仍按自己的 Markdown 位置与授权规则处理。
  let focus;
  let frame;
  function display() {
    if (focus && body.contains(start.node) && body.contains(focus.node))
      window.getSelection().setBaseAndExtent(start.node, start.offset, focus.node, focus.offset);
  }
  return {
    edge(direction) {
      focus = boundary(direction) || focus;
      display();
    },
    move(node, offset) {
      focus = { node, offset };
      // Chromium 的默认鼠标动作在 pointermove 之后再次移动插入点。
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(display);
    },
    finish(commit) {
      cancelAnimationFrame(frame);
      if (commit) display();
    },
  };
}

function pointInText(body, x, y) {
  const point = document.caretPositionFromPoint(x, y);
  if (!point || point.offsetNode.nodeType !== Node.TEXT_NODE || !body.contains(point.offsetNode)) return;
  const { offsetNode: node, offset } = point;
  // 空白区域的最近插入点可能位于隐藏栏或下一页。仅采信相邻字的实际范围。
  const range = document.createRange();
  for (const index of [offset - 1, offset]) {
    if (index < 0 || index >= node.length) continue;
    range.setStart(node, index);
    range.setEnd(node, index + 1);
    const rect = range.getBoundingClientRect();
    if (x >= rect.left - 1 && x <= rect.right + 1 && y >= rect.top - 2 && y <= rect.bottom + 2)
      return { node, offset };
  }
}

export function bindReadingEdge(options) {
  const { body, paper, signal, canTurn, turn, marks, feedback } = options;
  const capture = { capture: true, signal };
  let drag;
  let timer;
  function stop(commit = false) {
    const state = drag;
    if (!state) return;
    drag = undefined;
    clearTimeout(timer);
    if (paper.hasPointerCapture?.(state.pointer)) paper.releasePointerCapture(state.pointer);
    if (!commit) window.getSelection()?.removeAllRanges();
    state.selection?.finish?.(commit);
    paper.removeAttribute('data-extending');
  }
  function cursor(state) {
    if (!state.selection || state.turning) return;
    const point = pointInText(body, state.x, state.y);
    if (point) state.selection.move(point.node, point.offset);
  }
  async function cross(state, direction) {
    if (state !== drag || !canTurn(direction)) return;
    if (!state.selection) {
      const selected = window.getSelection();
      if (!selected?.rangeCount || selected.isCollapsed || !body.contains(selected.anchorNode)) return;
      const start = { node: selected.anchorNode, offset: selected.anchorOffset };
      state.selection = marks ? pdfSelection(options, start) : flowSelection(options, start);
      if (!state.selection) return;
      if (state.trusted) paper.setPointerCapture(state.pointer);
    }
    state.armed = false;
    if (state.selection.edge?.(direction) === false) return;
    state.turning = true;
    paper.dataset.extending = direction > 0 ? 'next' : 'previous';
    try {
      const ready = await turn(direction);
      if (state !== drag) return;
      if (!ready) return;
      state.selection.turned?.(direction);
      state.turning = false;
      if (state.armed) cursor(state);
    } catch (error) {
      if (state === drag) {
        stop();
        if (feedback) feedback(error.message, true);
        else throw error;
      }
    } finally {
      if (state === drag) {
        state.turning = false;
        paper.removeAttribute('data-extending');
      }
    }
  }
  body.addEventListener(
    'pointerdown',
    (event) => {
      if (
        event.button !== 0 ||
        event.altKey ||
        event.pointerType === 'touch' ||
        event.target.closest('table, pre.epub-code, input, textarea, [contenteditable]')
      )
        return;
      drag = { pointer: event.pointerId, armed: true, trusted: event.isTrusted };
    },
    { signal },
  );
  window.addEventListener(
    'pointermove',
    (event) => {
      if (!drag || drag.pointer !== event.pointerId || !(event.buttons & 1)) return;
      const { clientX: x, clientY: y } = event;
      drag.x = x;
      drag.y = y;
      cursor(drag);
      const box = paper.getBoundingClientRect();
      const edge = Math.min(34, Math.max(23, box.width * 0.033));
      const pages = marks && body.querySelectorAll('.pdf-page');
      const left = pages?.length ? Math.max(box.left, pages[0].getBoundingClientRect().left) : box.left;
      const right = pages?.length
        ? Math.min(box.right, pages[pages.length - 1].getBoundingClientRect().right)
        : box.right;
      const dir = y < box.top || y > box.bottom ? 0 : x >= right - edge ? 1 : x <= left + edge ? -1 : 0;
      if (!dir) drag.armed = true;
      if (drag.direction === dir) return;
      drag.direction = dir;
      clearTimeout(timer);
      if (dir && drag.armed && !drag.turning && canTurn(dir)) timer = setTimeout(cross, 420, drag, dir);
    },
    capture,
  );
  // 阻止原生拖选在翻页后把终点重置为鼠标下方的画布或纸面空白。
  window.addEventListener(
    'mousemove',
    (event) => {
      if (drag?.selection) event.preventDefault();
    },
    capture,
  );
  window.addEventListener(
    'pointerup',
    (event) => {
      if (!drag || event.pointerId !== drag.pointer) return;
      if (drag.selection && drag.armed) cursor({ ...drag, x: event.clientX, y: event.clientY });
      stop(true);
    },
    capture,
  );
  window.addEventListener(
    'keydown',
    (event) => {
      if (drag && event.key === 'Escape') {
        event.preventDefault();
        stop();
      }
    },
    capture,
  );
  window.addEventListener('blur', () => stop(), capture);
  window.addEventListener('pointercancel', () => stop(), capture);
  signal.addEventListener('abort', () => stop(), { once: true });
}
