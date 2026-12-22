import { bindSource } from '../highlights/sources.js';
import { highlightUI, highlightEntry } from '../highlights/workspace.js';
import { btn, esc, find, icon, indexPath, journal, modal, quickPath, ref, tool } from './ui.js';
import { catalog } from './catalog.js';
import { createEditor } from './editor.js';
import { draw, graphState, network } from './graph.js';
import { related, sheet } from './reading.js';

export function mountVault(root, api, onExit) {
  const touch = root.dataset.touch === 'true';
  const back = btn('exit', touch ? '书架' : '返回书架', 'back', 'exit', 'aria-label="返回书架"');
  const waitHeader = '<header class="topline">' + back + '<b>个人知识库</b></header>';
  const el = root.ownerDocument.createElement('div');
  el.className = 'vault-window';
  el.tabIndex = -1;
  root.replaceChildren(el);
  const $ = (q) => el.querySelector(q);
  const undo = [],
    redo = [],
    expanded = new Set();
  let data,
    notes,
    editor,
    graph,
    view,
    recent,
    index,
    busy = false,
    disposed = false,
    notification = '';
  const localDay = () => new Date().toLocaleDateString('sv-SE');
  let seenDay = localDay();
  const observer =
    typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(() => {
          if (data && !disposed) draw(el, data, view, graph);
        });
  observer?.observe(el);

  function paneSwitch() {
    const labels = {
      overview: ['目录', '概览', '最近'],
      list: ['目录', '列表'],
      note: ['目录', '正文', '关联'],
      journal: ['日历', '日记', '关联'],
      graph: notes.length ? [null, '图谱', '详情'] : [],
    }[view.page];
    const buttons = labels.map((label, index) => {
      if (!label) return '';
      const pane = ['side', 'work', 'rail'][index];
      const selected = pane === (view.pane || 'work');
      return btn('pane:' + pane, label, '', selected ? 'on' : '', 'aria-pressed="' + selected + '"');
    });
    return (
      '<div class="pane-switch" role="group" aria-label="切换面板">' +
      buttons.join('') +
      '</div>' +
      tool('search', 'search', '快速查找')
    );
  }
  function header() {
    return (
      '<header class="topline">' +
      back +
      (touch ? paneSwitch() : '') +
      '<span class="push"></span>' +
      btn('resume', touch ? '草稿' : '继续草稿', 'edit', 'outline', editor.hasDraft() ? '' : 'hidden') +
      '<nav aria-label="知识库工具">' +
      btn('home', '个人知识库', 'vault', ['overview', 'note', 'list'].includes(view.page) ? 'on' : '') +
      btn('today', '今日日记', 'calendar', view.page === 'journal' ? 'on' : '') +
      btn('graph', '关系图谱', 'graph', view.page === 'graph' ? 'on' : '') +
      btn('quick', '随手记', 'plus', 'main') +
      '</nav></header>'
    );
  }

  function locationLabel() {
    return ['note', 'journal'].includes(view.page) ? notes[view.id]?.path : notes.length + ' 篇 Markdown';
  }
  function status() {
    const text = locationLabel();
    const revision = (touch ? '版本 ' : 'dev-brain · ') + esc(data.sha.slice(0, 8));
    return (
      '<footer class="status row">' +
      icon('vault') +
      (touch ? btn('revision', revision, '', '', 'aria-label="查看版本与位置"') : revision) +
      '<span class="current-path" title="' +
      esc(text) +
      '">' +
      esc(text) +
      '</span><span class="push" role="status">' +
      esc(data.status) +
      '</span>' +
      btn('refresh', '刷新', '', 'outline') +
      '</footer>'
    );
  }

  function page() {
    const dirs = catalog(data, view, expanded);
    switch (view.page) {
      case 'graph':
        return network(data, view, graph);
      case 'list':
        return '<div class="journal">' + dirs.side() + dirs.list() + '</div>';
      case 'journal':
        return (
          '<div class="shell diary">' + dirs.calendar() + sheet(data, view) + related(notes, view) + '</div>'
        );
      case 'note':
        return '<div class="shell">' + dirs.side() + sheet(data, view) + related(notes, view) + '</div>';
      default:
        return '<div class="shell">' + dirs.side() + dirs.overview() + '</div>';
    }
  }

  function render() {
    if (disposed) return;
    if (touch) el.dataset.pane = view.pane || 'work';
    el.innerHTML =
      header() +
      (notification
        ? '<div class="row saved" role="status">' +
          esc(notification) +
          '<span class="push"></span>' +
          tool('dismiss', 'close', '关闭提示') +
          '</div>'
        : '') +
      page() +
      status();
    if (highlightUI()) {
      const current = $('article.copy') && notes[view.id];
      const entry = highlightEntry('note', current?.path);
      if (touch) $('.status').prepend(entry);
      else $('.topline .push').after(entry);
      if (current)
        bindSource($('article.copy'), {
          kind: 'note',
          sourceId: current.path,
          version: current.oid,
          title: current.title,
        });
    }
    if (data.locked) {
      for (const key of ['edit', 'new', 'quick', 'resume']) {
        for (const b of el.querySelectorAll('[data-a="' + key + '"]')) b.disabled = true;
      }
      if (!notes.some((n) => n.path === 'Daily/' + data.today + '.md')) {
        for (const b of el.querySelectorAll('[data-a="today"]')) b.disabled = true;
      }
      if (!journal(notes).length && $('[data-a="calendar"]')) $('[data-a="calendar"]').disabled = true;
    }
    if ($('[data-a="back"]')) $('[data-a="back"]').disabled = !undo.length;
    if ($('[data-a="forward"]')) $('[data-a="forward"]').disabled = !redo.length;
    el.focus({ preventScroll: true });
    const panel = $('.sheet,.tbl');
    if (panel) panel.scrollTop = view.scroll || 0;
    if ($('.side')) $('.side').scrollTop = view.sidebar || 0;
    if (view.origin >= 0 && !view.scroll) $('.pinpoint')?.scrollIntoView?.({ block: 'center' });
    draw(el, data, view, graph);
  }

  function remember() {
    return { ...view, scroll: $('.sheet,.tbl')?.scrollTop || 0, sidebar: $('.side')?.scrollTop || 0 };
  }
  function resetGraph() {
    graph.scale = 1;
    graph.pan = [0, 0];
  }
  function go(page, id = view.id, extra = {}) {
    undo.push(remember());
    redo.length = 0;
    view = {
      page,
      id,
      filter: -1,
      sub: '',
      tab: 'in',
      net: 'all',
      depth: 1,
      origin: -1,
      month: view.month,
      ...extra,
    };
    resetGraph();
    render();
  }
  function open(i, origin = -1, mention = false) {
    const n = notes[i];
    if (!n) return;
    if (recent.includes(i)) recent.splice(recent.indexOf(i), 1);
    recent.unshift(i);
    if (recent.length > 10) recent.pop();
    const diary = n.type === 1 && n.date;
    go(diary ? 'journal' : 'note', i, { origin, mention, month: diary ? n.date.slice(0, 7) : view.month });
  }
  function daily(date) {
    const n = notes.findIndex((note) => note.path === 'Daily/' + date + '.md');
    if (n >= 0) open(n);
    else if (!data.locked) editor.begin('daily', null, date);
  }

  function fileView(k) {
    const f = data.attachments[k];
    modal(
      el,
      '引用同一份原件',
      '<div class="meta">' +
        esc(f.path) +
        '</div><p class="muted">' +
        f.incoming.length +
        ' 篇笔记指向这份附件。</p>' +
        f.incoming.map((j) => ref(notes, j, 'result')).join(''),
    );
  }
  function results() {
    const term = $('.find').value;
    const ids = find(notes, term, recent, true);
    $('.hits').innerHTML =
      '<p class="muted">' +
      (term.trim() ? ids.length + ' 篇匹配' : '最近打开') +
      '</p>' +
      ids.map((i) => ref(notes, i, 'result')).join('');
  }
  function search() {
    const dialog = modal(
      el,
      '快速查找',
      '<input class="find" aria-label="查找笔记" placeholder="输入标题、路径或正文"><div class="hits"></div>',
    );
    const field = dialog.querySelector('.find');
    field.addEventListener('input', results);
    field.focus();
    results();
  }

  async function load(result) {
    if (busy) return;
    busy = true;
    const target = result?.path || (['note', 'journal'].includes(view?.page) ? notes[view.id].path : null);
    try {
      await editor?.flush();
      if (disposed) return;
      // A failed refresh (including revocation) must not leave the old catalog
      // reachable through the keyboard shortcut or a retained draft editor.
      editor?.destroy();
      editor = data = notes = view = recent = graph = null;
      el.innerHTML =
        waitHeader +
        '<div class="loading"><p role="status">' +
        (result ? esc(result.message) + '<br>' : '') +
        '正在读取个人知识库…</p></div>';
      const next = await api.vaultOpen();
      if (disposed) return;
      data = next;
      notes = data.rows;
      index = notes.findIndex((n) => n.path === indexPath);
      recent = [
        ...new Set(
          [index, notes.findIndex((n) => n.path === quickPath), journal(notes)[0]?.i].filter((i) => i >= 0),
        ),
      ];
      if (!recent.length && notes.length) recent.push(0);
      editor = createEditor(el, api, data, recent, load);
      graph = graphState();
      undo.length = 0;
      redo.length = 0;
      expanded.clear();
      view = {
        page: 'overview',
        id: index < 0 ? 0 : index,
        filter: -1,
        sub: '',
        tab: 'in',
        net: 'all',
        depth: 1,
        origin: -1,
        month: data.today.slice(0, 7),
      };
      notification = data.locked
        ? 'Mac 草稿异常，已暂停编辑。仍可阅读笔记和查看关系图。'
        : result?.message || '';
      const i = target ? notes.findIndex((n) => n.path === target) : -1;
      if (i >= 0) open(i);
      else render();
    } catch (e) {
      if (disposed) return;
      el.innerHTML =
        waitHeader +
        '<div class="loading"><h2>暂时无法打开个人知识库</h2><p role="alert">' +
        (result ? esc(result.message) + '<br>' : '') +
        esc(e.message) +
        '</p>' +
        btn('refresh', '重试', '', 'outline') +
        '</div>';
    } finally {
      busy = false;
    }
  }

  function changedMonth(delta) {
    const [year, month] = view.month.split('-').map(Number);
    view.month = new Date(Date.UTC(year, month - 1 + delta, 1)).toISOString().slice(0, 7);
    view.scroll = $('.sheet')?.scrollTop || 0;
    render();
  }
  function move(direction) {
    const from = direction === 'back' ? undo : redo,
      to = direction === 'back' ? redo : undo;
    if (!from.length) return;
    to.push(remember());
    view = from.pop();
    resetGraph();
    render();
  }

  el.addEventListener(
    'toggle',
    (e) => {
      const key = e.target.dataset?.fold;
      if (!key || !e.target.isConnected) return;
      if (e.target.open) expanded.add(key);
      else expanded.delete(key);
    },
    true,
  );
  el.addEventListener('keydown', (e) => {
    if (e.isComposing || busy) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      e.stopPropagation();
      if (data && !$('.dialog')) search();
    }
    if (e.key === 'Enter' && e.target.matches('.find')) $('.hits button')?.click();
  });

  el.addEventListener('click', (e) => {
    const button = e.target.closest('button[data-a]');
    if (!button) return;
    const [a, v, o] = button.dataset.a.split(':'),
      j = Number(v);
    if (a === 'exit') {
      onExit();
      return;
    }
    if (busy) return;
    const day = localDay();
    if (data && day !== seenDay) {
      seenDay = day;
      data.today = day;
    }
    switch (a) {
      case 'revision':
        modal(
          el,
          '版本与位置',
          '<p class="meta">' +
            esc(locationLabel()) +
            '</p><p>dev-brain · ' +
            esc(data.sha) +
            '</p><p class="meta">' +
            esc(data.status) +
            '</p>',
        );
        break;
      case 'pane':
        // Keep both the reading position and the selected calendar month when switching panes.
        view.pane = v;
        el.dataset.pane = v;
        for (const b of el.querySelectorAll('.pane-switch button')) {
          const selected = b === button;
          b.setAttribute('aria-pressed', String(selected));
          b.classList.toggle('on', selected);
        }
        break;
      case 'refresh':
        load();
        break;
      case 'home':
        go('overview', index < 0 ? 0 : index);
        break;
      case 'open':
      case 'result':
        open(j);
        break;
      case 'origin':
      case 'mention':
        open(j, view.id, a === 'mention');
        break;
      case 'list':
        go('list', view.id, { filter: j });
        break;
      case 'sub':
        go('list', view.id, { filter: j, sub: catalog(data, view, expanded).subgroups(j)[Number(o)][0] });
        break;
      case 'tab':
        view = remember();
        view.tab = v;
        render();
        break;
      case 'calendar': {
        const last = journal(notes)[0];
        if (last) open(last.i);
        else daily(data.today);
        break;
      }
      case 'today':
        daily(data.today);
        break;
      case 'day':
        daily(v);
        break;
      case 'prev':
      case 'next':
        changedMonth(a === 'next' ? 1 : -1);
        break;
      case 'search':
        search();
        break;
      case 'edit':
        if (!notes[view.id].readOnly) editor.begin('edit', notes[view.id]);
        break;
      case 'new':
      case 'quick':
      case 'resume':
        editor.begin(a);
        break;
      case 'close':
        $('.dialog')?.remove();
        break;
      case 'dismiss':
        notification = '';
        $('.saved')?.remove();
        break;
      case 'back':
      case 'forward':
        move(a);
        break;
      case 'file':
        fileView(j);
        break;
      case 'files':
        graph.showFiles = !graph.showFiles;
        resetGraph();
        render();
        break;
      case 'graph':
      case 'all':
        go('graph');
        break;
      case 'focus':
        go('graph', j, { net: 'local' });
        break;
      case 'local':
        go('graph', view.id, { net: 'local' });
        break;
      case 'depth':
        view.depth = 3 - view.depth;
        resetGraph();
        render();
        break;
      case 'filter':
        view.filter = j;
        resetGraph();
        render();
        break;
      case 'minus':
      case 'plus':
        graph.scale = Math.min(4.5, Math.max(0.7, graph.scale * (a === 'minus' ? 0.8 : 1.25)));
        draw(el, data, view, graph);
        break;
      case 'reset':
        resetGraph();
        draw(el, data, view, graph);
        break;
    }
  });

  const ui = highlightUI();
  const ready = load();
  if (ui) {
    ui.vault = {
      async open(mark) {
        await ready;
        if (disposed || !notes || busy || el.querySelector('dialog[open]')) return false;
        const i = notes.findIndex((n) => n.path === mark.sourceId && n.oid === mark.version);
        if (i < 0) return false;
        open(i);
        return true;
      },
      async leave() {
        if (busy) return false;
        await onExit();
        return disposed;
      },
    };
    ui.onVault?.();
  }
  return {
    ready,
    async flush() {
      await editor?.flush();
    },
    destroy() {
      disposed = true;
      if (ui) ui.vault = null;
      observer?.disconnect();
      editor?.destroy();
      el.remove();
    },
  };
}
