import { assignCovers, createBookCover, createFileCovers } from './book-covers.js';

const $ = selector => document.querySelector(selector);
const library = window.readingAssistant.library;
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
const cardIndexLabels = {
  pending: '等待索引',
  indexing: '索引中',
  partial: '索引不完整',
  failed: '索引失败',
};
const formats = { web: '网页', txt: 'TXT', epub: 'EPUB', pdf: 'PDF' };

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

function makeCard(item, location, starred, coverIndex, fileCovers) {
  const tile = element('div', 'book-tile');
  const open = element('button', 'book-card');
  open.type = 'button';
  open.dataset.book = item.id;
  const cover = createBookCover(item, coverIndex);
  open.title = item.title;
  const title = element('span', 'book-title', item.title);
  title.title = item.title;
  const meta = element('span', 'book-meta');
  const byline = element('span', 'book-byline', item.byline);
  if (item.byline) byline.title = item.byline;
  meta.append(
    element('span', 'book-format', formats[item.kind]),
    byline,
    element('span', '', positionLabel(item, location)),
  );
  const progress = element('span', 'book-progress');
  const fill = element('span', '');
  const percent = item.kind === 'pdf' && location && item.pageCount
    ? location.page / item.pageCount * 100 : location?.progress || 0;
  fill.style.width = percent + '%';
  progress.append(fill);
  progress.setAttribute('aria-hidden', 'true');
  const index = element('span', 'book-index');
  index.hidden = true;
  index.dataset.indexBook = item.id;
  open.append(cover, title, meta, progress, index);

  const options = element('button', 'book-options');
  options.type = 'button';
  options.dataset.options = item.id;
  options.setAttribute('aria-label', item.title + '的资料操作');
  options.title = '资料操作';
  options.setAttribute('aria-expanded', 'false');
  options.setAttribute('aria-controls', 'book-menu');
  tile.append(open, options);
  if (starred) {
    const badge = element('span', 'book-star');
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', '已标星');
    cover.append(badge);
  }
  if (['epub', 'pdf', 'web'].includes(item.kind)) fileCovers?.watch(cover);
  return tile;
}

export function createShelfHome({ open, update, report }) {
  let state = { items: [], locations: {}, starred: [] };
  let covers = new Map();
  const fileCovers = library.cover && createFileCovers(library.cover);
  let filter = 'all';
  let trigger;
  let deletingId;
  let busy = false;
  let snapshot;
  let indexTimer;
  let indexRequest = 0;
  let retrying = false;
  let indexUnavailable = false;

  // 取得快照后才将尚未登记的资料计为排队。原地更新，保留菜单、焦点和滚动位置。
  function renderIndex() {
    const documents = indexUnavailable ? undefined : snapshot?.documents;
    const records = new Map();
    const counts = {};
    if (documents) {
      for (const { id } of state.items) {
        const row = documents[id] ?? { state: 'pending' };
        records.set(id, row);
        counts[row.state] = (counts[row.state] || 0) + 1;
      }
    }
    for (const label of grid.querySelectorAll('[data-index-book]')) {
      const row = records.get(label.dataset.indexBook);
      const name = cardIndexLabels[row?.state];
      label.dataset.state = row?.state ?? '';
      label.hidden = !name;
      if (!name) {
        label.textContent = '';
        label.removeAttribute('title');
        label.removeAttribute('aria-label');
        continue;
      }
      const progress = row.total ? ' · ' + row.indexed + '/' + row.total : '';
      const text = name + progress;
      if (label.textContent !== text) label.textContent = text;
      label.title = row.total
        ? `关键词索引 ${row.keywords}/${row.total}，向量索引 ${row.indexed}/${row.total}`
        : name;
      label.setAttribute('aria-label', row.total ? name + '，' + label.title : text);
    }
    const working = (counts.pending || 0) + (counts.indexing || 0);
    const problems = (counts.failed || 0) + (counts.partial || 0);
    const error = state.items.length > 0 && (indexUnavailable || snapshot?.refreshFailed);
    const summary = [
      error && (indexUnavailable ? '无法读取索引状态' : '索引更新失败'),
      working && `${working} 份正在索引`,
      problems && `${problems} 份索引异常`,
      counts.offline && '本机向量服务离线，可继续用关键词查找',
    ].filter(Boolean).join(' · ');
    indexPanel.hidden = !summary && !retrying;
    if (indexSummary.textContent !== summary) indexSummary.textContent = summary;
    indexSummary.toggleAttribute('data-error', Boolean(error || problems));
    retryIndex.disabled = retrying;
    retryIndex.textContent = retrying ? '正在检查…' : '重试索引';
    retryIndex.hidden = indexPanel.hidden;
    // 即使所有单本提示都收起，服务故障时仍要定期检查恢复情况。
    if (working) return 1200;
    return error || problems || counts.offline ? 10000 : 0;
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
    const delay = renderIndex();
    if (delay) indexTimer = setTimeout(refreshIndex, delay);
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
      $('#continue-title').title = last.title;
      const position = $('#continue-position');
      const label = formats[last.kind] + ' · ' + positionLabel(last, locations[last.id]);
      position.textContent = label;
      if (last.byline) position.prepend(element('span', 'continue-byline', last.byline), ' · ');
    }
    const visible = items.filter(item => {
      const matches = filter === 'all' || filter === item.kind || (filter === 'starred' && starred.includes(item.id));
      return matches && [item.title, item.byline].filter(Boolean).join(' ').toLowerCase().includes(term);
    });
    fileCovers?.reset();
    grid.replaceChildren(
      ...visible.map(item => makeCard(item, locations[item.id], starred.includes(item.id), covers.get(item.id), fileCovers)),
    );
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
    star.textContent = state.starred.includes(button.dataset.options) ? '取消标星' : '标星';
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
      covers = assignCovers(state.items, covers);
      render();
      void refreshIndex();
    },
    show(focus) {
      home.hidden = false;
      void refreshIndex();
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
