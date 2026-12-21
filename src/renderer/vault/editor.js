import { address, btn, esc, find, label, modal, quickPath, symbols } from './ui.js';

const headings = { new: '新建笔记', daily: '写日记', quick: '追加随手记', edit: '编辑笔记' };
function initial(data, kind, note, date) {
  if (kind === 'daily') {
    return {
      kind,
      title: date,
      path: 'Daily/' + date + '.md',
      baseOid: null,
      text: (data.template || '# ' + date + '\n\n').replace(/\{\{date(?::YYYY-MM-DD)?\}\}/gu, date),
    };
  }
  if (kind === 'edit') return { kind, title: note.title, path: note.path, baseOid: note.oid, text: note.raw };
  if (kind === 'quick')
    return {
      kind,
      title: '随手记',
      path: quickPath,
      baseOid: data.rows.find((n) => n.path === quickPath)?.oid ?? null,
      text: '',
    };
  return { kind, title: '', path: '', text: '', baseOid: null };
}

// A single host-side draft slot survives navigation. Serialize writes; a slower
// save for a previous keystroke must never overwrite a newer draft or a publish.
export function createEditor(el, api, data, recent, onPublished) {
  let saved = data.draft,
    draft = saved,
    current = null,
    timer,
    write,
    dialog,
    busy = false,
    preview;
  const $ = (selector) => dialog?.querySelector(selector);
  const host = el.ownerDocument.defaultView;
  function guard(event) {
    if (write || saved !== draft || busy) {
      event.preventDefault();
      event.returnValue = true;
    }
  }
  host.addEventListener('beforeunload', guard);
  function indicator(message) {
    const hint = $('.draft-state');
    if (hint) hint.textContent = message;
  }
  function badge() {
    const resume = el.querySelector('[data-a="resume"]');
    if (resume) resume.hidden = !draft;
  }
  function failure(e) {
    const alert = $('[role="alert"]');
    if (alert) alert.textContent = e.message;
    indicator(saved === draft ? '草稿已保存在这台 Mac' : '草稿尚未保存，请检查后重试');
  }
  async function flush() {
    clearTimeout(timer);
    while (write || saved !== draft) {
      if (!write) {
        const next = draft;
        write = api
          .vaultDraft(next)
          .then(() => {
            saved = next;
          })
          .finally(() => {
            write = null;
          });
      }
      await write;
    }
    if (saved) indicator('草稿已保存在这台 Mac');
    badge();
  }
  function changed() {
    const input = $('textarea');
    if (!input) return;
    const title = $('.note-title')?.value ?? current.title;
    current = { ...current, title, text: input.value };
    draft = current;
    indicator('正在保存本机草稿…');
    $('[role="alert"]').textContent = '';
    clearTimeout(timer);
    timer = setTimeout(() => flush().catch(failure), 260);
    badge();
  }
  function suggest() {
    const box = $('textarea');
    const text = box.value.slice(0, box.selectionStart);
    const start = text.lastIndexOf('[[');
    const term = text.slice(start + 2);
    const host = $('.suggest');
    host.innerHTML = '';
    if (start < 0 || /[\]\n]/u.test(term)) return;
    const hits = find(data.rows, term, recent);
    host.innerHTML =
      hits
        .slice(0, 8)
        .map((i) =>
          btn(
            'insert:' + i,
            label(data.rows[i], 19),
            symbols[data.rows[i].type],
            '',
            'title="' + esc(data.rows[i].path) + '"',
          ),
        )
        .join('') || '<small>没找到同名笔记</small>';
  }
  function insert(i) {
    const box = $('textarea');
    const n = data.rows[i];
    const start = n ? box.value.lastIndexOf('[[', box.selectionStart) : box.selectionStart;
    if (start < 0) return;
    // The full path makes the newly inserted link unambiguous in Obsidian.
    const link = n ? '[[' + address(n) + '|' + n.title.replace(/[[\]|\r\n]/gu, ' ') + ']]' : '[[';
    box.setRangeText(link, start, box.selectionEnd, 'end');
    box.focus();
    changed();
    suggest();
  }
  function show(title, body, cls = '') {
    dialog = modal(el, title, body + '<p class="editor-error" role="alert"></p>', cls);
    dialog.addEventListener('input', (e) => {
      if (!e.isComposing) {
        changed();
        if (e.target.matches('textarea')) suggest();
      }
    });
    dialog.addEventListener('compositionend', () => {
      changed();
      suggest();
    });
    dialog.addEventListener('keydown', (e) => {
      if (e.isComposing || busy) return;
      if (e.key === 'Enter' && e.target.matches('textarea') && $('.suggest button')) {
        e.preventDefault();
        $('.suggest button').click();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && $('textarea')) {
        e.preventDefault();
        $('[data-a="review"]').click();
      }
    });
    dialog.addEventListener('click', (e) => {
      e.stopPropagation();
      const action = e.target.closest('[data-a]')?.dataset.a;
      if (action && !busy) handle(action).catch(failure);
    });
  }
  function compose() {
    preview = null;
    const kind = current.kind;
    const path =
      kind === 'quick'
        ? '00-Inbox/随手记.md · 追加到「待整理」'
        : kind === 'new'
          ? '30-Knowledge · 新建 Markdown 笔记'
          : current.path;
    const existing = data.rows.find((n) => n.path === current.path);
    const warning =
      kind !== 'new' && (existing?.oid ?? null) !== current.baseOid
        ? '<p class="editor-error">草稿和当前笔记版本不同。请先核对原文，保留需要的改动，应用不会覆盖其他版本。</p>'
        : '';
    show(
      headings[kind],
      '<p class="meta">' +
        esc(path) +
        '</p>' +
        warning +
        (kind === 'new'
          ? '<input class="note-title" maxlength="1024" placeholder="笔记标题" aria-label="笔记标题">'
          : '') +
        '<div class="row editbar">' +
        btn('link', '插入链接', 'link', 'outline') +
        '<small class="draft-state" role="status">' +
        (draft ? '草稿保存在这台 Mac' : '编辑时自动保存本机草稿') +
        '</small></div>' +
        '<textarea class="editor" maxlength="2097152" aria-label="编辑正文" placeholder="写下想法，输入 [[ 查找笔记"></textarea><div class="suggest"></div>' +
        '<div class="row">' +
        btn('discard', '放弃草稿', '', 'discard') +
        btn('close', '稍后继续', '', 'push') +
        btn('review', '预览写入', 'arrow', 'main', 'title="⌘ S 预览写入"') +
        '</div>',
      'compose ' + kind,
    );
    const box = $('textarea');
    box.value = current.text;
    if (kind === 'new') $('.note-title').value = current.title;
    if (kind === 'new' && !current.title) $('.note-title').focus();
    else {
      box.focus();
      if (kind === 'daily' || kind === 'quick' || current.path.startsWith('Daily/')) {
        box.setSelectionRange(box.value.length, box.value.length);
        box.scrollTop = box.scrollHeight;
      }
    }
  }
  function begin(kind, note, date) {
    if (data.locked) return;
    if (kind === 'resume') {
      if (!draft) return;
      current = draft;
    } else {
      const next = initial(data, kind, note, date);
      if (draft && (draft.kind !== kind || draft.path !== next.path)) {
        show(
          '有一份未完成的草稿',
          '<p class="meta">' +
            esc(draft.title || draft.path || '未命名笔记') +
            ' · 请先处理这份本机草稿，再开始新的编辑。</p><div class="row">' +
            btn('close', '返回', '', 'push') +
            btn('resume', '继续草稿', 'edit', 'main') +
            '</div>',
        );
        return;
      }
      current = draft || next;
    }
    compose();
  }
  function close() {
    dialog?.remove();
    current = null;
    dialog = null;
    preview = null;
    badge();
  }
  async function perform(task) {
    busy = true;
    const original = dialog;
    original.setAttribute('aria-busy', 'true');
    for (const field of original.querySelectorAll('button,input,textarea')) field.disabled = true;
    try {
      await task();
    } finally {
      busy = false;
      original.removeAttribute('aria-busy');
      for (const field of original.querySelectorAll('button,input,textarea')) field.disabled = false;
    }
  }
  async function handle(action) {
    const [command, i] = action.split(':');
    switch (command) {
      case 'link':
      case 'insert':
        insert(Number(i));
        break;
      case 'close':
        await perform(async () => {
          await flush();
          close();
        });
        break;
      case 'resume':
        begin('resume');
        break;
      case 'edit-again':
        compose();
        break;
      case 'discard':
        if (!draft) {
          close();
          break;
        }
        show(
          '放弃这份草稿？',
          '<p class="meta">这会清除本机尚未写入的内容。私人库中的原文保持不变。</p><div class="row">' +
            btn('edit-again', '继续编辑', '', 'push') +
            btn('discard-confirm', '确认放弃', '', 'outline discard') +
            '</div>',
        );
        break;
      case 'discard-confirm':
        await perform(async () => {
          clearTimeout(timer);
          if (write) await write;
          await api.vaultDraft(null);
          saved = draft = null;
          close();
        });
        break;
      case 'review':
        if (!current.text.trim() || (current.kind === 'new' && !current.title.trim())) {
          $('[role="alert"]').textContent = '请填写完整的标题和正文。';
          return;
        }
        await perform(async () => {
          draft = current;
          await flush();
          preview = await api.vaultPreview(current);
          show(
            '确认写入私人库',
            '<p class="meta">dev-brain / ' +
              esc(preview.path) +
              '</p><p class="muted">请核对下面的最终全文。确认后会将这份文件提交到私有 GitHub 仓库的 main 分支。</p><pre class="final-raw"></pre><div class="row">' +
              btn('edit-again', '返回编辑', '', 'push') +
              btn('publish', '确认写入私人库', 'check', 'main') +
              '</div>',
            'review',
          );
          const text = $('.final-raw');
          text.textContent = preview.raw;
          if (current.kind === 'quick') text.scrollTop = text.scrollHeight;
        });
        break;
      case 'publish':
        if (!preview) return;
        await perform(async () => {
          const token = preview.token;
          preview = null;
          $('[role="alert"]').textContent = '正在核对版本并写入…';
          try {
            const result = await api.vaultPublish(token);
            saved = draft = null;
            close();
            await onPublished(result);
          } catch (e) {
            if (dialog) {
              compose();
              failure(e);
            }
          }
        });
        break;
    }
  }
  return {
    begin,
    flush,
    hasDraft: () => !!draft,
    destroy: () => {
      clearTimeout(timer);
      host.removeEventListener('beforeunload', guard);
    },
  };
}
