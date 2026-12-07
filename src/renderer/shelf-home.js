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
const formats = { web: '网页', txt: 'TXT', pdf: 'PDF' };
const covers = { web: ['0% 0%', '0% 100%'], txt: ['50% 0%', '50% 100%'], pdf: ['100% 0%', '100% 100%'] };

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
  open.append(cover, title, meta, progress);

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
      renderViewpoints();
    },
    show(focus) {
      home.hidden = false;
      void refreshViewpoints();
      if (focus) $('#shelf-title').focus({ preventScroll: true });
    },
    hide() {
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
