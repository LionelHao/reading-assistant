import { button, element } from './reflection-fields.js';

function action(id, text, run, style = '') {
  const control = button(text, run, style);
  control.id = 'quality-' + id;
  return control;
}

function choices(title, hint, style, labels, toggle) {
  const field = element('fieldset');
  const legend = element('legend', '', title);
  if (hint) legend.append(element('small', '', hint));
  const row = element('div', style);
  for (const value of labels) row.append(button(value, () => toggle(value)));
  field.append(legend, row);
  return field;
}

function editor(options, finish, confirm, write) {
  const { entry, whole, updating } = options;
  let rating = entry?.rating;
  const reasons = new Set(entry?.reasons);
  const excerpt = element('blockquote', '', options.excerpt);
  const scale = choices(
    whole ? '整场讨论对你有帮助吗？' : '这条回复对你有帮助吗？',
    '',
    'quality-scale',
    options.ratings,
    (value) => {
      rating = value;
      refresh();
    },
  );
  const chips = choices('具体原因', '选填 · 可多选', 'quality-chips', options.reasons, (value) => {
    if (reasons.has(value)) reasons.delete(value);
    else reasons.add(value);
    refresh();
  });
  const label = element('label', '', '补充说明');
  label.htmlFor = 'quality-note';
  const length = element('small', 'quality-count');
  label.append(element('small', '', '选填'), length);
  const note = element('textarea');
  note.id = label.htmlFor;
  note.rows = 3;
  note.maxLength = 300;
  note.placeholder = whole ? '聊完后，什么更清楚了？还有什么没说清？' : '哪句话帮到了你，或你希望怎么答？';
  note.value = entry?.note || '';
  note.addEventListener('input', refresh);

  const save = action(
    'save',
    updating ? '更新整场标注' : entry ? '保存修改' : '保存标注',
    () => write({ type: 'save', rating, reasons: [...reasons], note: note.value.trim() }),
    'primary',
  );
  function refresh() {
    for (const item of scale.querySelectorAll('button')) {
      item.setAttribute('aria-pressed', String(item.textContent === rating));
    }
    for (const item of chips.querySelectorAll('button')) {
      item.setAttribute('aria-pressed', String(reasons.has(item.textContent)));
    }
    length.textContent = note.value.length + ' / ' + note.maxLength;
    save.disabled = !rating || note.value.length > note.maxLength;
  }
  function dismiss() {
    const changed =
      rating !== entry?.rating ||
      note.value !== (entry?.note || '') ||
      reasons.size !== (entry?.reasons.length || 0) ||
      entry?.reasons.some((reason) => !reasons.has(reason));
    if (changed) confirm(false);
    else finish();
  }
  refresh();
  const actions = [action('cancel', '取消', dismiss), save];
  if (entry) actions.unshift(action('remove', '移除标注', () => confirm(true), 'danger'));
  const fine = element(
    'small',
    'quality-privacy',
    '标注和说明会写入本机日志，供日后复查，不会发给伙伴或产品团队。',
  );
  return {
    content: [excerpt, scale, chips, label, note, fine],
    actions,
    focus: scale.querySelector('[aria-pressed=true]') || scale.querySelector('button'),
    dismiss,
  };
}

function preview({ items, excluded }, finish) {
  const summary = element('small', 'quality-summary');
  summary.setAttribute('role', 'status');
  const update = () => {
    const selected = items.filter((item) => !excluded.has(item.target)).length;
    summary.textContent = `已选 ${selected} / ${items.length} 份标注`;
  };
  const records = items.map(({ target, label, rating, reasons, note, scope }) => {
    const row = element('section', 'quality-record');
    const caption = element('label');
    const input = element('input');
    input.type = 'checkbox';
    input.checked = !excluded.has(target);
    const verdict = element('strong', '', rating);
    caption.append(input, element('span', '', label), verdict);
    const details = element('div');
    if (scope) details.append(element('small', '', `截至第 ${scope.round} 轮 · ${scope.replies} 条回复`));
    if (reasons.length) details.append(element('p', '', reasons.join(' · ')));
    if (note) details.append(element('p', '', note));
    verdict.hidden = details.hidden = !input.checked;
    input.addEventListener('change', () => {
      if (input.checked) excluded.delete(target);
      else excluded.add(target);
      verdict.hidden = details.hidden = !input.checked;
      update();
    });
    row.append(caption, details);
    return row;
  });
  update();
  const back = action('return', '返回讨论', finish, 'primary');
  return {
    content: [
      element('blockquote', '', '勾选想预览的标注。不附带文章、提问或回复原文。'),
      ...records,
      element('small', 'quality-privacy', '勾选只影响预览，不改变本机日志，也不会发送。'),
    ],
    actions: [summary, back],
    focus: records[0]?.querySelector('input') || back,
    dismiss: finish,
  };
}

// 两个面板共享窗口里唯一的对话框，后台面板重置时不能清除前台的输入。
const dialogs = new WeakMap();

export function createQualityDialog() {
  if (dialogs.has(document)) return dialogs.get(document);
  const dialog = element('dialog');
  dialog.id = 'quality-dialog';
  dialog.setAttribute('aria-labelledby', 'quality-title');
  dialog.setAttribute('aria-describedby', 'quality-meta');
  const heading = element('h2');
  heading.id = 'quality-title';
  const close = action('dismiss', '', dismiss, 'ui-icon-close reader-icon-button');
  close.setAttribute('aria-label', '关闭');
  const header = element('header', 'settings-header');
  header.append(heading, close);
  const meta = element('p');
  meta.id = 'quality-meta';
  const content = element('div', 'quality-content');
  const error = element('div', 'danger');
  error.id = 'quality-error';
  error.setAttribute('role', 'alert');
  const footer = element('footer');
  dialog.append(header, meta, content, error, footer);
  document.body.append(dialog);
  let current;

  function reset(panel) {
    if (panel && current?.panel !== panel) return;
    current = undefined;
    if (dialog.open) dialog.close();
    heading.textContent = meta.textContent = error.textContent = '';
    content.replaceChildren();
    footer.replaceChildren();
  }

  function finish() {
    if (!current) return;
    const closed = current.closed;
    reset();
    closed();
  }

  function display(title, view) {
    heading.textContent = title;
    error.textContent = '';
    current.view = view;
    current.busy = close.disabled = content.inert = footer.inert = false;
    content.replaceChildren(...view.content);
    footer.replaceChildren(...view.actions);
    if (!dialog.open) dialog.showModal();
    content.scrollTop = 0;
    view.focus.focus();
  }

  function dismiss() {
    if (current && !current.busy) current.view.dismiss();
  }
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) {
      dismiss();
    }
  });

  function edit(options) {
    reset();
    const session = { panel: options.panel, closed: options.closed };
    current = session;
    meta.textContent = options.meta;
    const form = editor(options, finish, confirm, write);
    const resume = () => display(options.title, form);
    resume();

    function confirm(remove) {
      if (current !== session || session.busy) return;
      const back = action('resume', '继续编辑', resume);
      const accept = action(
        'accept',
        remove ? '确认移除' : '放弃修改',
        remove ? () => write({ type: 'remove' }) : finish,
        'danger',
      );
      const warning = remove
        ? '只移除这份质量标注。原文、讨论和其他标注都会保留。'
        : '本次修改还没有保存。放弃后，已保存的标注保持不变。';
      display(remove ? '移除这份标注？' : '放弃这次修改？', {
        content: [element('p', '', warning)],
        actions: [back, accept],
        focus: back,
        dismiss: resume,
      });
    }

    // 旧讨论的异步写入不能关闭后来打开的对话框，也不能覆盖它的草稿。
    async function write(command) {
      if (current !== session || session.busy) return;
      session.busy = close.disabled = content.inert = footer.inert = true;
      const control = footer.lastElementChild;
      control.disabled = true;
      error.textContent = '';
      try {
        await options.submit(command);
      } catch (failure) {
        if (current !== session) return;
        control.disabled = false;
        resume();
        error.textContent = failure?.message || '操作未完成，请重试。';
        return;
      }
      if (current === session) finish();
    }
  }

  const controller = {
    edit,
    preview(options) {
      reset();
      current = { panel: options.panel, closed: options.closed };
      meta.textContent = '可供产品团队参考的内容';
      display('反馈预览', preview(options, finish));
    },
    reset,
  };
  dialogs.set(document, controller);
  return controller;
}
