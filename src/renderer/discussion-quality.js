import { button } from './reflection-fields.js';
import { createQualityDialog } from './quality-dialog.js';

function replyLabel({ turn, speech, round, failed, label }) {
  const phase =
    speech?.phase === 'response'
      ? ' · 回应'
      : turn.speeches?.some((item) => item.phase === 'response')
        ? ' · 首答'
        : '';
  return (
    (label || speech?.name || '阅读助理') + ' · 第 ' + round + ' 轮' + phase + (failed ? ' · 生成失败' : '')
  );
}

function rangeLabel(round, replies) {
  return '截至第 ' + round + ' 轮 · ' + replies + ' 条回复';
}

export function createDiscussionQualityPanel(panel, messages) {
  const quality = createQualityPanel(panel, messages, window.readingAssistant.quality);
  panel.querySelector('.discussion-origin-actions').append(quality.toggle);
  messages.before(quality.overview, quality.status);
  return {
    reset: quality.reset,
    update(session, rows, blocked) {
      const anchor = session?.anchor;
      const eligible =
        anchor &&
        (anchor.scope === 'document'
          ? anchor.text === '' || (!session.id && anchor.text === undefined)
          : (anchor.scope === 'selection' || anchor.scope === undefined) && anchor.text?.trim());
      if (blocked || !eligible) return quality.reset();
      quality.update({ document: session.document, session: session.id }, rows);
    },
  };
}

// 每次流式更新都会替换消息节点。标注只跟随稳定的发言 ID，不依赖署名或 DOM 下标。
export function createQualityPanel(panel, messages, api, prefix = '') {
  const controls = document.getElementById('quality-controls').content.cloneNode(true);
  const fields = new Map();
  for (const node of controls.querySelectorAll('[id]')) {
    fields.set(node.id, node);
    node.id = prefix + node.id;
  }
  const find = (name) => fields.get('quality-' + name);
  const toggle = find('mode');
  const overview = find('overview');
  const all = find('all');
  const preview = find('preview');
  const status = find('status');
  toggle.setAttribute('aria-controls', overview.id + ' ' + messages.id);
  toggle.setAttribute('aria-describedby', status.id);
  const dialog = api && createQualityDialog();
  const excluded = new Set();
  let owner;
  let request;
  let data;
  let editing;
  let lastRound;
  let busy = false;
  let replies = new Map();

  function notice(text = '') {
    status.hidden = !text;
    status.textContent = text;
  }

  function updateButtons() {
    const saved = new Map(data?.entries.map((item) => [item.target, item]));
    const whole = saved.get('all');
    const count = replies.size;
    const extra = whole ? count - whole.scope.replies : 0;
    toggle.setAttribute('aria-checked', String(Boolean(request)));
    overview.hidden = !data;
    if (data) {
      find('all-title').textContent = whole ? '整场讨论' : '标注整场讨论';
      find('range').textContent =
        extra > 0
          ? '已评至第 ' + whole.scope.round + ' 轮 · 新增 ' + extra + ' 条回复'
          : rangeLabel(whole?.scope.round ?? lastRound, count);
      find('result').textContent =
        editing === 'all' ? '正在标注' : whole ? '✓ ' + whole.rating + (extra > 0 ? ' · 更新' : '') : '';
      find('summary').hidden = !saved.size;
      find('count').textContent = '已标注 ' + saved.size + ' 处 · 仅本机';
    }
    for (const [target, row] of replies) {
      if (row.status) row.status.hidden = Boolean(data) && !row.failed;
      if (!data) {
        row.section.classList.remove('quality-active');
        row.control?.remove();
        row.control = undefined;
        continue;
      }
      if (!row.control) {
        const control = button('', () => edit(target), 'quality-rate ui-icon-quality-tag');
        control.setAttribute('aria-haspopup', 'dialog');
        control.dataset.target = target;
        // 老版只有合并回复，没有伙伴署名行，在回复下方留入口。
        if (row.status) row.status.after(control);
        else (row.section.querySelector('.discussion-reply') ?? row.section.firstElementChild).after(control);
        row.control = control;
      }
      const item = saved.get(target);
      const selected = editing === target;
      row.control.disabled = busy;
      row.section.classList.toggle('quality-active', selected);
      row.control.classList.toggle('quality-rated', Boolean(item));
      row.control.textContent = selected ? '正在标注' : item ? '✓ ' + item.rating + ' · 修改' : '标注这条';
      row.control.setAttribute('aria-label', row.control.textContent + '，' + replyLabel(row));
    }
  }

  // 仅更新标注按钮，保留打开的出处、追问草稿和当前可见的消息。
  function refresh() {
    const bottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 4;
    const top = messages.getBoundingClientRect().top;
    const first = !bottom && [...messages.children].find((row) => row.getBoundingClientRect().bottom > top);
    const y = first && first.getBoundingClientRect().top;
    updateButtons();
    if (bottom) messages.scrollTop = messages.scrollHeight;
    else if (first) messages.scrollTop += first.getBoundingClientRect().top - y;
  }

  function leave() {
    request = data = editing = undefined;
    dialog?.reset(panel);
    notice();
    refresh();
    find('result').textContent = find('range').textContent = find('count').textContent = '';
    find('summary').hidden = true;
  }

  function reset() {
    if (!owner) return;
    leave();
    owner = undefined;
    toggle.hidden = true;
    excluded.clear();
    replies.clear();
  }

  function update(next, rows) {
    if (!api) return;
    const ready = Boolean((next.session || next.work || next.highlight) && rows.length);
    if (
      owner?.session !== next.session ||
      owner?.document !== next.document ||
      owner?.work !== next.work ||
      owner?.highlight !== next.highlight
    )
      reset();
    owner = next;
    replies = new Map(rows.map((row) => [row.speech ? row.turn.id + '/' + row.speech.id : row.turn.id, row]));
    lastRound = rows.at(-1)?.round;
    toggle.hidden = false;
    if (ready && toggle.disabled) notice();
    if (!ready && request) leave();
    toggle.disabled = !ready;
    if (!ready) notice('有完整回复或生成失败的发言后可以标注。');
    if (data) updateButtons();
  }

  function setBusy(value) {
    busy = all.disabled = preview.disabled = value;
    for (const row of replies.values()) {
      if (row.control) row.control.disabled = value;
    }
  }

  toggle.addEventListener('click', async () => {
    if (!owner || toggle.disabled) return;
    if (request) return leave();
    const active = {};
    request = active;
    toggle.setAttribute('aria-checked', 'true');
    notice('正在读取本机标注…');
    try {
      const result = await api.read(owner);
      if (request !== active) return;
      data = result;
      notice();
      refresh();
    } catch (error) {
      if (request !== active) return;
      leave();
      notice('未能读取质量标注。' + error.message);
    }
  });
  panel.addEventListener('keydown', (event) => {
    if (!request || event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    leave();
    toggle.focus({ preventScroll: true });
  });

  function edit(target) {
    if (!data || editing) return;
    const active = request;
    const { revision, ratings, overallReasons, singleReasons, entries } = data;
    const whole = target === 'all';
    const entry = entries.find((item) => item.target === target);
    const row = replies.get(target);
    const range = [...replies.keys()];
    const updating = Boolean(whole && entry && entry.scope.replies < range.length);
    const hasFailure = whole ? [...replies.values()].some((item) => item.failed) : row.failed;
    const choices = whole ? overallReasons : singleReasons;
    const context = updating
      ? '上次评到第 ' + entry.scope.round + ' 轮。保存后会包含新增的回复。'
      : '这次评价涵盖当前讨论中已完成和生成失败的发言，不影响单条标注。';
    editing = target;
    updateButtons();
    dialog.edit({
      panel,
      title: whole ? (updating ? '更新整场讨论' : '标注整场讨论') : '标注这条回复',
      meta: whole ? rangeLabel(lastRound, range.length) : replyLabel(row),
      excerpt: whole
        ? context
        : row.section.querySelector('.discussion-reply')?.textContent ||
          '这次发言生成失败，没有可展示的回复。',
      whole,
      updating,
      ratings,
      entry,
      reasons: hasFailure ? ['生成失败', ...choices] : choices,
      async submit(command) {
        if (request !== active) throw new Error('讨论已切换，请重新标注。');
        const result = await api.change(owner, {
          ...command,
          revision,
          target,
          ...(whole && command.type === 'save' && { range }),
        });
        if (request !== active) return;
        if (command.type === 'remove') excluded.delete(target);
        data = result;
      },
      closed() {
        if (request !== active) return;
        editing = undefined;
        refresh();
        (whole ? all : replies.get(target)?.control)?.focus({ preventScroll: true });
      },
    });
  }

  all.addEventListener('click', () => edit('all'));
  preview.addEventListener('click', () => {
    if (!data) return;
    const items = data.entries.flatMap((item) => {
      if (item.target === 'all') return [{ ...item, label: '整场讨论' }];
      const row = replies.get(item.target);
      return row ? [{ ...item, label: replyLabel(row) }] : [];
    });
    dialog.preview({ panel, items, excluded, closed: () => preview.focus({ preventScroll: true }) });
  });
  return { toggle, overview, status, update, reset, setBusy };
}
