const $ = selector => document.querySelector(selector);
const library = window.readingAssistant.library;
const sync = window.readingAssistant.sync;
const home = $('#shelf-home');
const grid = $('#book-grid');
const filters = [...document.querySelectorAll('[data-filter]')];
const search = $('#shelf-search');
const menu = $('#book-menu');
const star = $('#star-book');
const removal = $('#delete-dialog');
const confirm = $('#confirm-delete');
const cancel = $('#cancel-delete');
const removeError = $('#delete-error');
const indexPanel = $('#shelf-index');
const indexSummary = $('#shelf-index-status');
const retryIndex = $('#retry-index');
const indexLabels = {
  pending: '等待索引',
  indexing: '索引中',
  ready: '索引就绪',
  partial: '索引不完整',
  failed: '索引失败',
  empty: '暂无可读文字',
  offline: '向量服务离线',
  unavailable: '状态不可用',
};
const formats = { web: '网页', txt: 'TXT', epub: 'EPUB', pdf: 'PDF' };
const covers = { epub: ['50% 100%', '100% 0%'], web: ['0% 0%', '0% 100%'], txt: ['50% 0%', '50% 100%'], pdf: ['100% 0%', '100% 100%'] };

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function positionLabel(item, location) {
  if (!location) return '待读';
  if (item.kind === 'pdf') return '第 ' + location.page + ' 页';
  if (location.progress >= 100) return '已读完';
  if (location.progress > 0) return '读至 ' + location.progress + '%';
  return '阅读中';
}

function makeCard(item, location, starred) {
  const tile = element('div', 'book-tile');
  const open = element('button', 'book-card');
  open.type = 'button';
  open.dataset.book = item.id;
  const cover = element('span', 'book-cover');
  cover.style.backgroundPosition = covers[item.kind][parseInt(item.id.at(-1), 16) % 2];
  cover.setAttribute('aria-hidden', 'true');
  const title = element('span', 'book-title', item.title);
  title.title = item.title;
  const meta = element('span', 'book-meta');
  meta.append(element('span', '', formats[item.kind]), element('span', '', positionLabel(item, location)));
  const progress = element('span', 'book-progress');
  const fill = element('span', '');
  const percent = item.kind === 'pdf' && location && item.pageCount
    ? location.page / item.pageCount * 100 : location?.progress || 0;
  fill.style.width = percent + '%';
  progress.append(fill);
  progress.setAttribute('aria-hidden', 'true');
  const index = element('span', 'book-index');
  index.dataset.indexBook = item.id;
  open.append(cover, title, meta, progress, index);

  const options = element('button', 'book-options', '⋯');
  options.type = 'button';
  options.dataset.options = item.id;
  options.setAttribute('aria-label', item.title + '的资料操作');
  options.setAttribute('aria-expanded', 'false');
  options.setAttribute('aria-controls', 'book-menu');
  tile.append(open, options);
  if (starred) {
    const badge = element('span', 'book-star', '★');
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', '已标星');
    tile.append(badge);
  }
  return tile;
}

export function createShelfHome({ open, openSource, update, report }) {
  let state = { items: [], locations: {}, starred: [] };
  let filter = 'all';
  let trigger;
  let deletingId;
  let busy = false;
  let entries = [];
  let archiveState;
  let request = 0;
  let snapshot;
  let indexTimer;
  let indexRequest = 0;
  let retrying = false;
  let indexUnavailable = false;

  // Count actual shelf items, including those the index has not registered yet.
  // Update labels in place so an open menu, focus and scroll position survive polling.
  function renderIndex() {
    const records = new Map(state.items.map(({ id }) => [
      id, snapshot?.documents[id] ?? { state: indexUnavailable ? 'unavailable' : 'pending' },
    ]));
    indexPanel.hidden = !records.size;
    const counts = {};
    for (const row of records.values()) counts[row.state] = (counts[row.state] || 0) + 1;
    for (const label of grid.querySelectorAll('[data-index-book]')) {
      const row = records.get(label.dataset.indexBook);
      if (!row) continue;
      const progress = row.total ? ' · ' + row.indexed + '/' + row.total : '';
      const text = indexLabels[row.state] + progress;
      if (label.textContent !== text) label.textContent = text;
      label.dataset.state = row.state;
      label.title = row.total
        ? `关键词索引 ${row.keywords}/${row.total}，向量索引 ${row.indexed}/${row.total}`
        : indexLabels[row.state];
      label.setAttribute('aria-label', row.total ? indexLabels[row.state] + '，' + label.title : text);
    }
    const working = (counts.pending || 0) + (counts.indexing || 0);
    const problems = (counts.failed || 0) + (counts.partial || 0);
    const error = indexUnavailable || snapshot?.refreshFailed;
    const summary = [
      error && (indexUnavailable ? '无法读取索引状态' : '索引更新失败'),
      !indexUnavailable && `本机索引就绪 ${counts.ready || 0}/${records.size} 份`,
      working && `${working} 份处理中`,
      problems && `${problems} 份待修复`,
      counts.empty && `${counts.empty} 份暂无正文`,
      counts.offline && '本机向量服务离线，可继续用关键词查找',
    ].filter(Boolean).join(' · ');
    if (indexSummary.textContent !== summary) indexSummary.textContent = summary;
    indexSummary.toggleAttribute('data-error', Boolean(error || problems));
    retryIndex.disabled = retrying;
    retryIndex.textContent = retrying ? '正在检查…' : '重试索引';
    retryIndex.hidden = !retrying && !error && !working && !problems && !counts.offline;
    return working;
  }

  function stopIndexUpdates() {
    clearTimeout(indexTimer);
    indexRequest++;
  }

  async function refreshIndex() {
    stopIndexUpdates();
    if (home.hidden || document.hidden || !state.items.length || retrying) return;
    const sequence = indexRequest;
    try {
      const result = await window.readingAssistant.discussion.indexStatus();
      if (sequence !== indexRequest) return;
      snapshot = result.shelf;
      indexUnavailable = false;
    } catch {
      if (sequence !== indexRequest) return;
      indexUnavailable = true;
    }
    const working = renderIndex();
    if (!retryIndex.hidden) {
      indexTimer = setTimeout(refreshIndex, working && !indexUnavailable ? 1200 : 10000);
    }
  }

  retryIndex.addEventListener('click', async () => {
    if (retrying || home.hidden) return;
    stopIndexUpdates();
    retrying = true;
    renderIndex();
    try {
      snapshot = await window.readingAssistant.discussion.retryIndex();
      indexUnavailable = false;
      report('已重新检查书架，索引进度会自动更新。');
    } catch {
      report('索引更新失败，请稍后重试。', true);
    } finally {
      retrying = false;
      renderIndex();
      void refreshIndex();
    }
  });
  document.addEventListener('visibilitychange', refreshIndex);
  window.addEventListener('pagehide', stopIndexUpdates);

  function renderViewpoints() {
    const list = $('#viewpoints-list');
    const expanded = new Set([...list.querySelectorAll('details[open]')].map(card => card.dataset.viewpoint));
    const status = $('#viewpoints-status');
    status.hidden = entries.length > 0;
    status.textContent = '授权提炼的观点会显示在这里。';
    const sourceById = new Map(state.items.map(book => [book.id, book]));
    list.replaceChildren(...entries.map(entry => {
      const source = sourceById.get(entry.document);
      const card = element('details', 'viewpoint-card');
      card.dataset.viewpoint = entry.id;
      card.open = expanded.has(entry.id);
      const summary = element('summary', 'viewpoint-summary');
      summary.append(element('strong', '', entry.title), element('span', 'viewpoint-source',
        [source?.title || entry.documentTitle || '原资料', entry.anchor.page && ('第 ' + entry.anchor.page + ' 页')]
          .filter(Boolean).join(' · ')));
      const text = element('p', 'viewpoint-text', entry.markdown);
      const actions = element('div', 'viewpoint-actions');
      const origin = element('button', '', '回到原文');
      origin.disabled = !source;
      if (!source) origin.title = '原资料目前不在书架中';
      origin.addEventListener('click', () => void openSource(entry));
      actions.append(origin);
      if (entry.url) {
        const github = element('button', '', '查看 GitHub 观点');
        github.addEventListener('click', () => void library.openLink(entry.url).catch(error => report(error.message, true)));
        actions.append(github);
      } else {
        actions.append(element('span', 'viewpoint-source', entry.status === 'failed' ? '等待重试同步' :
          entry.status === 'review' ? '等待 GitHub 合入' : '等待同步'));
      }
      card.append(summary, text, actions);
      return card;
    }));
  }

  async function refreshViewpoints() {
    const sequence = ++request;
    try {
      entries = await sync.viewpoints().then(next => sequence === request ? next : entries);
      if (sequence === request) renderViewpoints();
    } catch (error) {
      if (sequence !== request) return;
      const status = $('#viewpoints-status');
      status.hidden = false;
      status.textContent = error.message;
    }
  }

  window.addEventListener('reading-sync-status', ({ detail }) => {
    const next = detail.jobs.filter(job => job.kind === 'archive').map(job => job.id + job.status).join('|');
    if (next === archiveState) return;
    archiveState = next;
    if (!home.hidden) void refreshViewpoints();
  });

  function closeMenu(restore = false) {
    if (!trigger) return;
    const previous = trigger;
    trigger = undefined;
    previous.setAttribute('aria-expanded', 'false');
    menu.hidden = true;
    if (restore) previous.focus({ preventScroll: true });
  }

  function activeFilter() {
    return filters.find(button => button.dataset.filter === filter);
  }

  function focusOptions(id) {
    const options = grid.querySelector('[data-options="' + CSS.escape(id) + '"]');
    (options || activeFilter()).focus({ preventScroll: true });
  }

  function render() {
    closeMenu();
    const { items, locations, starred, active } = state;
    const term = search.value.trim().toLowerCase();
    const last = items.find(item => item.id === active);
    $('#library-count').textContent = '共 ' + items.length + ' 份资料';
    $('#continue-card').hidden = !last;
    if (last) {
      $('#continue-title').textContent = last.title;
      $('#continue-position').textContent = formats[last.kind] + ' · ' + positionLabel(last, locations[last.id]);
    }
    const visible = items.filter(item => {
      const matches = filter === 'all' || filter === item.kind || (filter === 'starred' && starred.includes(item.id));
      return matches && [item.title, item.byline].filter(Boolean).join(' ').toLowerCase().includes(term);
    });
    grid.replaceChildren(...visible.map(item => makeCard(item, locations[item.id], starred.includes(item.id))));
    renderIndex();
    $('#shelf-empty').hidden = visible.length > 0;
    $('#import-empty').hidden = items.length > 0;
    $('#shelf-empty-message').textContent = !items.length ? '书架还没有资料。' :
      filter === 'starred' && !term ? '还没有标星的资料。' : '没有找到匹配的资料。';
  }

  function showMenu(button) {
    if (trigger === button) {
      closeMenu(true);
      return;
    }
    closeMenu();
    trigger = button;
    trigger.setAttribute('aria-expanded', 'true');
    star.textContent = state.starred.includes(button.dataset.options) ? '★ 取消标星' : '☆ 标星';
    menu.hidden = false;
    const bounds = button.getBoundingClientRect();
    menu.style.left = Math.max(8, bounds.right - menu.offsetWidth) + 'px';
    menu.style.top = (bounds.bottom + menu.offsetHeight + 8 < innerHeight
      ? bounds.bottom + 5 : bounds.top - menu.offsetHeight - 5) + 'px';
    star.focus({ preventScroll: true });
  }

  grid.addEventListener('click', event => {
    const options = event.target.closest('[data-options]');
    const book = event.target.closest('[data-book]');
    if (options) showMenu(options);
    if (book) {
      closeMenu();
      void open(book.dataset.book);
    }
  });
  $('#continue-reading').addEventListener('click', () => void open(state.active));
  search.addEventListener('input', render);
  filters.forEach(button => button.addEventListener('click', () => {
    filter = button.dataset.filter;
    filters.forEach(tab => tab.setAttribute('aria-pressed', String(tab === button)));
    render();
  }));

  document.addEventListener('click', event => {
    if (trigger && !event.target.closest('#book-menu, [data-options]')) closeMenu();
  });
  document.addEventListener('focusin', event => {
    if (trigger && event.target !== trigger && !menu.contains(event.target)) closeMenu();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !trigger) return;
    event.preventDefault();
    closeMenu(true);
  });
  $('#home-scroll').addEventListener('scroll', () => closeMenu(), { passive: true });
  window.addEventListener('resize', () => closeMenu());

  star.addEventListener('click', async () => {
    if (!trigger || busy) return;
    const id = trigger.dataset.options;
    const shouldStar = !state.starred.includes(id);
    busy = true;
    closeMenu(true);
    try {
      update(await library.setStarred(id, shouldStar));
      if (!home.hidden) focusOptions(id);
      report(shouldStar ? '已标星' : '已取消标星');
    } catch (error) {
      report(error.message, true);
    } finally {
      busy = false;
    }
  });
  $('#delete-book').addEventListener('click', () => {
    if (!trigger || busy) return;
    const item = state.items.find(({ id }) => id === trigger.dataset.options);
    deletingId = item.id;
    $('#delete-name').textContent = item.title;
    removeError.hidden = true;
    closeMenu(true);
    removal.showModal();
    cancel.focus();
  });
  cancel.addEventListener('click', () => removal.close());
  removal.addEventListener('cancel', event => {
    if (busy) event.preventDefault();
  });
  confirm.addEventListener('click', async () => {
    if (busy || !deletingId) return;
    busy = true;
    confirm.disabled = cancel.disabled = true;
    removeError.hidden = true;
    try {
      update(await library.remove(deletingId));
      removal.close();
      focusOptions(deletingId);
      report('已从书架删除资料');
    } catch (error) {
      removeError.textContent = error.message;
      removeError.hidden = false;
    } finally {
      busy = false;
      confirm.disabled = cancel.disabled = false;
    }
  });

  return {
    setState(next) {
      state = next;
      render();
      void refreshIndex();
      renderViewpoints();
    },
    show(focus) {
      home.hidden = false;
      void refreshIndex();
      void refreshViewpoints();
      if (focus) $('#shelf-title').focus({ preventScroll: true });
    },
    hide() {
      stopIndexUpdates();
      closeMenu();
      home.hidden = true;
    },
    clearFilters() {
      filter = 'all';
      search.value = '';
      filters.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.filter === filter)));
      render();
    },
  };
}
