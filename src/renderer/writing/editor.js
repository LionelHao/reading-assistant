import { element, button } from '../reflection-fields.js';
import { renderManuscript, manuscriptSelection, manuscriptRange } from './markdown.js';

// The version returned by one write is the prerequisite for the next. Checkpoints
// drain pending writes first, including typing that occurred during a slow save.
export function createEditor(paper, { title, body, save, finish, discard }) {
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
  page.append(heading, meta, source);
  paper.replaceChildren(page);
  let dirty = false;
  let saving;
  let timer;
  let ending = false;
  let composing = false;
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
    timer = setTimeout(() => void flush(false), 450);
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
      status.textContent = dirty ? '等待保存…' : '已保存到本机';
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

export function showManuscript(paper, { work, menu, locked, choose, active, protect, notice }) {
  const page = element('article', 'writing-page');
  const prose = element('div', 'writing-prose');
  prose.id = 'writing-prose';
  renderManuscript(prose, work.body);
  page.append(
    element('h1', '', work.title),
    element('small', '', work.body.replace(/\s/g, '').length + ' 字　·　第 ' + work.version + ' 版'),
    prose,
  );
  paper.replaceChildren(page);
  const highlights = window.CSS?.highlights;
  const marked = new Map();
  for (const turn of work.turns) {
    if (turn.selection?.exact && turn.version === work.version) {
      const range = manuscriptRange(prose, turn.selection);
      if (range) marked.set(range, turn.selection);
    }
  }
  if (highlights && window.Highlight) {
    highlights.set('writing-marks', new window.Highlight(...marked.keys()));
    const current = active?.exact && manuscriptRange(prose, active);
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
  function update() {
    menu.hidden = true;
    const selection = manuscriptSelection(prose);
    if (!selection || !selection.text.trim()) return;
    const range = window.getSelection()?.getRangeAt(0);
    const box = range?.getBoundingClientRect?.();
    if (!box) return;
    if (selection.text.length > 8000) {
      notice('一次最多划选 8000 个字符。', true);
      return;
    }
    menu.replaceChildren(button('划线讨论', () => choose(selection, 'discuss'), 'primary'));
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
  document.addEventListener('selectionchange', update);
  paper.onscroll = () => {
    menu.hidden = true;
  };
  return () => {
    highlights?.delete('writing-current');
    highlights?.delete('writing-marks');
    document.removeEventListener('selectionchange', update);
    paper.onscroll = null;
    menu.hidden = true;
    menu.replaceChildren();
  };
}
