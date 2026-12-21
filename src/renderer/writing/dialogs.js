import { button, element } from '../reflection-fields.js';

export function row(...children) {
  const line = element('div', 'writing-row');
  line.append(...children);
  return line;
}

export function createDialogs(dialog) {
  let busy = false;
  dialog.addEventListener('cancel', (event) => {
    if (busy) event.preventDefault();
  });

  // Only the explicit positive action commits. A failed operation keeps the data and focus in this dialog.
  function show(title, children, actionLabel, submit, { cancelLabel = '取消', onCancel, onSaved } = {}) {
    if (busy) return;
    const heading = element('h2', '', title);
    heading.id = 'writing-modal-title';
    const notice = element('div', 'writing-error');
    notice.setAttribute('role', 'alert');
    const body = element('div', 'writing-modal-content');
    body.append(...children);
    const controls = row();
    const cancel = button(submit || onSaved ? cancelLabel : '关闭', () => dialog.close());
    controls.append(cancel);
    dialog.onclose = () => {
      if (dialog.open) return;
      dialog.replaceChildren();
      onCancel?.();
    };
    if (submit || onSaved) {
      const confirm = button(
        actionLabel,
        async () => {
          if (busy) return;
          busy = true;
          cancel.disabled = confirm.disabled = true;
          body.inert = true;
          notice.textContent = '';
          try {
            await submit?.();
            dialog.onclose = null;
            dialog.close();
            dialog.replaceChildren();
            onSaved?.();
          } catch (error) {
            notice.textContent = error.message || '操作未完成，请重试。';
          } finally {
            busy = false;
            cancel.disabled = confirm.disabled = false;
            body.inert = false;
          }
        },
        'primary',
      );
      controls.append(confirm);
    }
    dialog.replaceChildren(heading, body, notice, controls);
    if (!dialog.open) dialog.showModal();
    cancel.focus();
  }
  return { show };
}

export function chooseMaterials({ work, sources, includeSources, dialogs, save, onSaved }) {
  const labels = {
    shelf: '书架资料',
    work: '工作笔记',
    daily: '日记',
    inbox: '收件箱',
    viewpoints: '已归档观点',
    works: '已发布个人作品',
  };
  const sections = [];
  function choice(text, value) {
    const box = element('input');
    box.type = 'checkbox';
    box.checked = value;
    const label = element('label', 'writing-option');
    label.append(box, element('span', '', text));
    return { box, label };
  }
  const toggles = [];
  if (includeSources) {
    sections.push(
      element('strong', '', '写作时可主动查阅'),
      element(
        'small',
        '',
        '以下选择适用于 Mac 和相连设备的所有写作讨论。查到的相关片段会交给配置的模型。日记和收件箱仅限已索引内容。',
      ),
    );
    const grid = element('div', 'writing-grid');
    for (const [id, name] of Object.entries(labels)) {
      const { box, label } = choice(name, sources.includes(id));
      grid.append(label);
      toggles.push({ id, box });
    }
    sections.push(grid);
  }
  sections.push(
    element('strong', '', '允许用于本篇正文'),
    element(
      'small',
      '',
      '勾选的材料用于本篇起稿与改写。取消后，后续生成不再使用该材料，已经写下的正文仍保留。',
    ),
  );
  const checks = [];
  for (const material of work?.materials || []) {
    const { box, label } = choice(
      (labels[material.source] || '材料') +
        ' · ' +
        material.title +
        (material.locator ? ' · ' + material.locator : ''),
      material.approved,
    );
    const excerpt = element('blockquote', 'writing-quote', material.text);
    sections.push(label, excerpt);
    checks.push({ box, material });
  }
  const selected = () => (includeSources ? toggles.filter((t) => t.box.checked).map((t) => t.id) : sources);
  function update() {
    for (const { box, material } of checks) {
      box.disabled = !selected().includes(material.source);
      if (box.disabled) box.checked = false;
    }
  }
  for (const { box } of toggles) box.onchange = update;
  update();
  if (!checks.length) sections.push(element('p', 'writing-muted', '本篇暂未查阅其他材料。'));
  dialogs.show(
    includeSources ? '写作取材' : '核对本篇材料',
    sections,
    includeSources ? '保存设置' : '确认并生成',
    async () => {
      await save(
        selected(),
        checks
          .filter((c) => !c.box.disabled && c.box.checked !== c.material.approved)
          .map((c) => ({ op: c.box.checked ? 'approve' : 'revoke', key: c.material.id })),
      );
    },
    { onSaved },
  );
}
