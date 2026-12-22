import { bindSource, rangeOf } from '../highlights/sources.js';
import { highlightUI } from '../highlights/workspace.js';
import { element, button } from '../reflection-fields.js';
import { renderManuscript, manuscriptCaret, manuscriptSelection, manuscriptRange } from './markdown.js';

// The version returned by one write is the prerequisite for the next. Checkpoints
// drain pending writes first, including typing that occurred during a slow save.
export function createEditor(paper, { title, body, caret, save, finish, discard }) {
  const page = element('article', 'writing-page writing-editor');
  const heading = element('input');
  heading.id = 'writing-title';
  heading.placeholder = '作品标题';
  heading.setAttribute('aria-label', '作品标题');
  heading.maxLength = 160;
  heading.value = title;
  const source = element('textarea');
  source.id = 'writing-body';
  source.setAttribute('aria-label', 'Markdown 正文');
  source.placeholder = '从这里开始写……';
  source.maxLength = 500000;
  source.value = body;
  source.spellcheck = false;
  const status = element('small');
  status.setAttribute('role', 'status');
  const count = element('small');
  const meta = element('div', 'writing-line');
  const abandon = button('放弃未保存的修改', discard);
  abandon.hidden = true;
  meta.append(count, status, abandon);
  page.append(meta, heading, source);
  paper.replaceChildren(page);
  let dirty = false;
  let saving;
  let timer;
  let ending = false;
  let composing = false;
  // The mobile editor sends a complete Markdown snapshot over the private
  // connection. Coalesce typing pauses, but never delay an explicit finish.
  const delay = paper.closest('#mobile-root') ? 1000 : 450;
  function measure() {
    count.textContent = 'Markdown　' + source.value.replace(/\s/g, '').length + ' 字';
  }
  function guard(event) {
    if (dirty || saving || ending) {
      event.preventDefault();
      event.returnValue = true;
    }
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => void flush(false), delay);
  }
  async function flush(checkpoint) {
    if (saving) return;
    if (!checkpoint && (!dirty || composing || ending)) return;
    dirty = false;
    abandon.hidden = true;
    status.className = '';
    status.textContent = '正在保存…';
    saving = save({ title: heading.value.trim() || '未命名作品', body: source.value, checkpoint });
    try {
      await saving;
      status.textContent = dirty ? '等待保存…' : '已保存到 Mac';
      if (dirty && !ending) schedule();
    } catch (error) {
      dirty = true;
      abandon.hidden = false;
      status.className = 'writing-error';
      status.textContent = '未保存。' + error.message;
      if (checkpoint) throw error;
    } finally {
      saving = undefined;
    }
  }
  page.oninput = () => {
    dirty = true;
    abandon.hidden = true;
    measure();
    status.textContent = '等待保存…';
    schedule();
  };
  page.addEventListener('compositionstart', () => {
    composing = true;
  });
  page.addEventListener('compositionend', () => {
    composing = false;
    schedule();
  });
  page.onkeydown = (event) => {
    if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      finish();
    }
  };
  window.addEventListener('beforeunload', guard);
  measure();
  if (caret > 0) {
    // textarea 将 CRLF 归一为单个换行，源码字符位置仍按原文计算。
    const at = body.slice(0, caret).replace(/\r\n/g, '\n').length;
    source.setSelectionRange(at, at);
  }
  source.focus();
  function dispose() {
    clearTimeout(timer);
    window.removeEventListener('beforeunload', guard);
  }
  return {
    dispose,
    async finish() {
      clearTimeout(timer);
      ending = source.readOnly = heading.readOnly = true;
      try {
        if (saving) await saving;
        await flush(true);
        dispose();
      } finally {
        ending = source.readOnly = heading.readOnly = false;
      }
    },
  };
}

export function protectedSelection(work, selection) {
  return work.protectedText.some((text) => {
    const start = work.body.indexOf(text, Math.max(0, selection.start - text.length + 1));
    return start >= 0 && start < selection.end;
  });
}

// 跨段选文没有可信的源码区间。只在这次对照中保存 DOM 路径，不改写讨论请求的 exact 或偏移。
const visualSelections = new WeakMap();

function rememberSelection(prose, work, selection, range) {
  const path = (node) => {
    const steps = [];
    while (node !== prose) {
      steps.unshift(Array.prototype.indexOf.call(node.parentNode.childNodes, node));
      node = node.parentNode;
    }
    return steps;
  };
  visualSelections.set(selection, {
    id: work.id,
    version: work.version,
    start: path(range.startContainer),
    end: path(range.endContainer),
    from: range.startOffset,
    to: range.endOffset,
    text: range.toString(),
  });
}

function previewRange(prose, work, selection) {
  if (selection?.exact) return manuscriptRange(prose, selection);
  const saved = visualSelections.get(selection);
  if (!saved || saved.id !== work.id || saved.version !== work.version) return null;
  const locate = (path) => path.reduce((node, i) => node?.childNodes[i], prose);
  const start = locate(saved.start);
  const end = locate(saved.end);
  if (
    !start ||
    !end ||
    saved.from > (start.length ?? start.childNodes.length) ||
    saved.to > (end.length ?? end.childNodes.length)
  )
    return null;
  const range = document.createRange();
  range.setStart(start, saved.from);
  range.setEnd(end, saved.to);
  return range.toString() === saved.text ? range : null;
}

export function showManuscript(paper, work) {
  const page = element('article', 'writing-page');
  const prose = element('div', 'writing-prose');
  prose.id = 'writing-prose';
  renderManuscript(prose, work.body);
  const header = element('header', 'writing-byline');
  header.append(
    element('h1', '', work.title),
    element('small', '', work.body.replace(/\s/g, '').length + ' 字　·　第 ' + work.version + ' 版'),
  );
  page.append(header, prose);
  paper.replaceChildren(page);
  return { page, prose };
}

// 移动正文容器会折叠其中已有的 Range。分页器就位后再创建标记和选文。
export function bindManuscript(
  paper,
  prose,
  { work, menu, locked, choose, active, protect, notice, tables, reveal },
) {
  // 超高表格在页内滚动，收放讨论后仍应能看到刚才划选的行。
  const grids = Array.from(prose.querySelectorAll('table'));
  if (tables?.version === work.version) {
    for (const [index, left, top] of tables.offsets) {
      if (!grids[index]) continue;
      grids[index].scrollLeft = left;
      grids[index].scrollTop = top;
    }
  }
  const highlights = window.CSS?.highlights;
  const marked = new Map();
  for (const turn of work.turns) {
    if (turn.selection?.exact && turn.version === work.version) {
      const range = manuscriptRange(prose, turn.selection);
      if (range) marked.set(range, turn.selection);
    }
  }
  const current = previewRange(prose, work, active);
  const start = current?.startContainer;
  const cell = (start?.nodeType === 1 ? start : start?.parentElement)?.closest('td,th');
  cell?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', container: 'nearest' });
  if (highlights && window.Highlight) {
    highlights.set('writing-marks', new window.Highlight(...marked.keys()));
    if (current) highlights.set('writing-current', new window.Highlight(current));
  }
  prose.onclick = (event) => {
    if (event.target.closest('a') || !window.getSelection()?.isCollapsed) return;
    for (const [range, anchor] of marked) {
      for (const box of range.getClientRects()) {
        if (
          event.clientX >= box.left &&
          event.clientX <= box.right &&
          event.clientY >= box.top &&
          event.clientY <= box.bottom
        ) {
          choose(anchor, 'discuss');
          return;
        }
      }
    }
  };
  const automatic = !!highlightUI();
  if (automatic) {
    bindSource(
      prose,
      { kind: 'work', sourceId: work.id, title: work.title, version: String(work.version) },
      {
        reveal,
        actions(mark) {
          if (mark.parts.length !== 1) return [];
          const range = rangeOf(prose, mark.parts[0]);
          if (!range) return [];
          // The reader stores displayed offsets. Re-check against the original
          // manuscript before allowing any protected write or replacement.
          const selected = window.getSelection();
          selected.removeAllRanges();
          selected.addRange(range);
          const selection = manuscriptSelection(prose);
          if (selection && !selection.exact) rememberSelection(prose, work, selection, range);
          selected.removeAllRanges();
          if (!selection || selection.text.length > 8000) return [];
          const items = [['在全文讨论', () => choose(selection, 'discuss')]];
          if (!locked) {
            items.push(['建议改写', () => choose(selection, 'suggest')]);
            if (selection.exact && !protectedSelection(work, selection)) {
              items.push(['直接改写', () => choose(selection, 'rewrite')]);
              if (!work.protectedText.includes(selection.text))
                items.push(['保护原文', () => protect(selection.text)]);
            }
          }
          return items;
        },
      },
    );
  }
  let selecting = false;
  // 拖选跨栏文字时不让浮层遮住尚未落定的选区。
  prose.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    selecting = true;
    menu.hidden = true;
  });
  function finishSelection() {
    if (!selecting) return;
    selecting = false;
    update();
  }
  function update() {
    if (automatic || selecting) return;
    menu.hidden = true;
    const selection = manuscriptSelection(prose);
    if (!selection) return;
    if (selection.text.length > 8000) {
      notice('一次最多划选 8000 个字符。', true);
      return;
    }
    const range = window.getSelection()?.getRangeAt(0);
    const bounds = paper.getBoundingClientRect();
    const box = range?.getClientRects
      ? Array.from(range.getClientRects()).findLast(
          (rect) =>
            rect.width > 1 &&
            rect.bottom > bounds.top &&
            rect.top < bounds.bottom &&
            rect.right > bounds.left &&
            rect.left < bounds.right,
        )
      : range?.getBoundingClientRect?.();
    if (!box) return;
    if (!selection.exact) rememberSelection(prose, work, selection, range);
    menu.replaceChildren(
      button('划线讨论', () => choose(selection, 'discuss'), 'primary ui-icon-discuss-selection'),
    );
    if (!locked) {
      menu.append(button('建议改写', () => choose(selection, 'suggest')));
      const rewrite = button('直接改写', () => choose(selection, 'rewrite'));
      rewrite.disabled = !selection.exact || protectedSelection(work, selection);
      if (rewrite.disabled) rewrite.title = '请选中连续、未受保护的原文。';
      menu.append(rewrite);
      if (selection.exact && !work.protectedText.includes(selection.text))
        menu.append(button('保护原文', () => protect(selection.text)));
    }
    menu.hidden = false;
    const left = box.left + box.width / 2 - menu.offsetWidth / 2;
    menu.style.left = Math.max(8, Math.min(left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    menu.style.top =
      (box.top >= menu.offsetHeight + 12
        ? box.top - menu.offsetHeight - 8
        : Math.min(box.bottom + 8, window.innerHeight - menu.offsetHeight - 8)) + 'px';
  }
  menu.onmousedown = (event) => event.preventDefault();
  const endEvents = ['pointerup', 'pointercancel', 'blur'];
  for (const type of endEvents) window.addEventListener(type, finishSelection);
  document.addEventListener('selectionchange', update);
  paper.onscroll = () => {
    menu.hidden = true;
  };
  return {
    range: current,
    editorOffset: (anchor) => manuscriptCaret(prose, anchor - 1),
    tablePositions() {
      const offsets = [];
      for (const [index, table] of grids.entries()) {
        if (table.scrollLeft || table.scrollTop) offsets.push([index, table.scrollLeft, table.scrollTop]);
      }
      if (offsets.length) return { version: work.version, offsets };
    },
    dispose() {
      highlights?.delete('writing-current');
      highlights?.delete('writing-marks');
      for (const type of endEvents) window.removeEventListener(type, finishSelection);
      document.removeEventListener('selectionchange', update);
      paper.onscroll = null;
      menu.hidden = true;
      menu.replaceChildren();
    },
  };
}
