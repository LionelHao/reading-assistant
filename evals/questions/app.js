// Serialized into the offline page: all dependencies are injected by the generator.
export function reviewApp(window, document, createReviewIO, createReader, createAnnotationPanel, fields) {
  const root = document.getElementById('review-040');
  const $ = (s) => root.querySelector(s);
  const body = $('#rv-body'),
    msg = $('#rv-msg'),
    inbox = $('#rv-inbox'),
    storageMessage = $('#rv-storage');
  const data = JSON.parse(document.getElementById('rv-data').textContent);
  const { cases: items, abilities, volume, volumeLabel, hash } = data;
  const byId = new Map(items.map((q) => [q.id, q]));
  const groups = Map.groupBy(items, (q) => q.family);
  const group = (q) => groups.get(q.family);
  const find = (id) => byId.get(id);
  const state = { id: items[0].id, tab: 0, page: 'reading' };
  const notes = [],
    keep = new Set(),
    drafts = new Map();
  const esc = (x) =>
    String(x ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  const btn = (a, t, c = '', v = '', more = '') =>
    '<button type="button" data-act="' +
    a +
    '" class="' +
    c +
    '" data-val="' +
    esc(v) +
    '" ' +
    more +
    '>' +
    t +
    '</button>';
  const text = (label, item) => '<span class="' + label + '">' + esc(item) + '</span>';
  const current = () => find(state.id);
  const saved = (id) => notes.filter((n) => n.id === id);
  const hasDraft = (id) => !!drafts.get(id)?.body.trim();
  const reviewed = (q) => !!(keep.has(q.id) || saved(q.id).length);
  function getDraft(q) {
    if (!drafts.has(q.id))
      drafts.set(q.id, { id: q.id, kind: 'change', path: 'all', quote: '', start: 0, body: '', editing: 0 });
    return drafts.get(q.id);
  }
  const locate = (q, p) => fields(q).find((f) => f.path === p);
  const io = createReviewIO(data, fields);
  const ctx = {
    data,
    group,
    notes,
    keep,
    find,
    hasDraft,
    reviewed,
    state,
    getDraft,
    saved,
    esc,
    btn,
    text,
    locate,
    fields,
    io,
    snapshot,
  };
  const reader = createReader(ctx);
  const { write, queue, preview } = createAnnotationPanel(ctx);
  $('#rv-volume').textContent = volumeLabel + ' · ' + items.length + ' 题';
  $('.bread').textContent += ' · ' + volumeLabel;

  // The storage key ties a draft to the exact deck. A tab with stale data never overwrites another tab.
  const storageKey = 'question-review/v1/' + data.suite + '/' + volume + '/' + hash;
  let previous = null;
  function snapshot() {
    return {
      id: state.id,
      tab: state.tab,
      keep: [...keep],
      notes,
      drafts: [...drafts.values()].filter(
        (d) => d.body || d.editing || d.quote || d.path !== 'all' || d.kind === 'remove',
      ),
    };
  }
  function apply(s) {
    state.id = s.id;
    state.tab = s.tab;
    state.page = 'reading';
    keep.clear();
    s.keep.forEach((id) => keep.add(id));
    notes.splice(0, notes.length, ...s.notes);
    drafts.clear();
    s.drafts.forEach((d) => drafts.set(d.id, d));
  }
  function parseProgress(source) {
    let file;
    try {
      file = JSON.parse(source);
    } catch {
      throw Error('无法解析进度文件，请检查 JSON 格式。');
    }
    return io.unpack(file);
  }
  function restore() {
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw) apply(parseProgress(raw));
      previous = raw;
    } catch {
      storageMessage.textContent = '无法读取本机进度。你仍可审阅，请在离开前备份进度。';
    }
  }
  function remember(force = false) {
    const file = io.pack(snapshot());
    try {
      const store = window.localStorage;
      if (!force && store.getItem(storageKey) !== previous) {
        storageMessage.textContent = '本机进度有变化或无法识别，已暂停自动保存。请先备份本页，再刷新核对。';
        return;
      }
      const raw = JSON.stringify(file);
      if (raw !== previous || force) store.setItem(storageKey, raw);
      previous = raw;
      storageMessage.textContent = '';
    } catch {
      storageMessage.textContent = '本机存储不可用或空间不足。请在离开前备份进度，否则本次改动会丢失。';
    }
  }
  function download(name, file) {
    const blob = new window.Blob([JSON.stringify(file, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
  }
  function importFile(file) {
    if (!file) return;
    if (file.size > 16 * 1024 * 1024) {
      msg.textContent = '进度文件超过 16 MiB，未导入。';
      return;
    }
    const input = new window.FileReader();
    input.onerror = () => {
      msg.textContent = '文件读取失败，已保留当前进度。';
    };
    input.onload = () => {
      let s;
      try {
        s = parseProgress(input.result);
      } catch (error) {
        msg.textContent = error.message + ' 已保留当前进度。';
        return;
      }
      if (
        !window.confirm(
          '导入' +
            volumeLabel +
            '进度（保留 ' +
            s.keep.length +
            ' 题，批注 ' +
            s.notes.length +
            ' 条，草稿 ' +
            s.drafts.length +
            ' 份）会替换本页和本机同卷进度。确认继续吗？',
        )
      )
        return;
      apply(s);
      filters = initialFilters();
      body.replaceChildren();
      render();
      remember(true);
      updateHash();
      msg.textContent = '已导入' + volumeLabel + '审阅进度。';
    };
    input.readAsText(file);
  }

  // All filters are applied together. A filtered list must never split the comparison view.
  function initialFilters() {
    return { search: '', ability: 'all', actor: 'all', status: 'all' };
  }
  let filters = initialFilters();
  const searchText = new Map(
    items.map((q) => [
      q.id,
      [
        '040-' + q.id,
        q.title,
        q.variant,
        q.origin,
        q.ref,
        q.family,
        ...q.actors,
        q.setup,
        ...q.history,
        ...q.materials,
        ...q.steps,
      ]
        .join(' ')
        .toLowerCase(),
    ]),
  );
  const statuses = {
    all: '全部状态',
    open: '未审阅',
    keep: '已保留',
    notes: '有批注',
    change: '建议修改',
    remove: '建议删除',
    draft: '有草稿',
  };
  function matches(q) {
    if (filters.ability !== 'all' && q.id[0] !== filters.ability) return false;
    if (filters.actor !== 'all' && !q.actors.includes(filters.actor)) return false;
    if (filters.search && !searchText.get(q.id).includes(filters.search.trim().toLowerCase())) return false;
    switch (filters.status) {
      case 'open':
        return !reviewed(q);
      case 'keep':
        return keep.has(q.id);
      case 'notes':
        return saved(q.id).length > 0;
      case 'change':
      case 'remove':
        return saved(q.id).some((n) => n.kind === filters.status);
      case 'draft':
        return hasDraft(q.id);
      default:
        return true;
    }
  }
  function selector(name, label, options) {
    return (
      '<select id="rv-' +
      name +
      '" data-filter="' +
      name +
      '" aria-label="' +
      label +
      '">' +
      Object.entries(options)
        .map(
          ([key, value]) =>
            '<option value="' +
            esc(key) +
            '" ' +
            (filters[name] === key ? 'selected' : '') +
            '>' +
            esc(value) +
            '</option>',
        )
        .join('') +
      '</select>'
    );
  }
  function navigation() {
    const choices = { all: '全部能力' };
    for (const key of new Set(items.map((q) => q.id[0]))) choices[key] = key + ' · ' + abilities[key][0];
    const actors = { all: '全部伙伴' };
    for (const name of new Set(items.flatMap((q) => q.actors))) actors[name] = name;
    return (
      '<nav class="shelf" aria-label="题目目录">' +
      btn('menu', '', 'mobile-trigger', '', 'aria-expanded="false"') +
      '<div class="shelf-head"><div class="line"><h2 class="heading">' +
      volumeLabel +
      '</h2><span class="mini" id="rv-progress"></span></div>' +
      '<div class="track"><div></div></div><div class="filters"><input id="rv-search" type="search" autocomplete="off" aria-label="搜索题号或关键词" placeholder="题号、书名或原问…" value="' +
      esc(filters.search) +
      '">' +
      selector('ability', '按能力筛选', choices) +
      selector('actor', '按伙伴筛选', actors) +
      selector('status', '按状态筛选', statuses) +
      '</div>' +
      '<div class="matching line"><span id="rv-matches" aria-live="polite"></span>' +
      btn('reset', '清除筛选', 'flat') +
      '</div></div>' +
      '<div class="directory"></div></nav>'
    );
  }
  function entry(q) {
    const entries = saved(q.id);
    const label = hasDraft(q.id)
      ? 'draft'
      : entries.some((n) => n.kind === 'remove')
        ? 'remove'
        : entries.length
          ? 'change'
          : keep.has(q.id)
            ? 'keep'
            : 'open';
    const mark = { keep: '✓', draft: '草', remove: '删', change: '改', open: '' }[label];
    const flag = mark ? text('flag ' + label, mark) : '<span class="status"></span>';
    const description = group(q).length > 1 ? text('variant', q.variant) : '';
    return btn(
      'jump',
      text('mono', q.id) + '<span class="name">' + esc(q.title) + description + '</span>' + flag,
      'entry',
      q.id,
      'aria-current="' +
        (q.id === state.id) +
        '" aria-label="' +
        esc(q.id + ' ' + q.title + ' ' + q.variant + ' ' + statuses[label]) +
        '"',
    );
  }
  function list(visible) {
    const count = items.filter(reviewed).length;
    const progress = '已审 ' + count + ' / ' + items.length;
    $('#rv-progress').textContent = progress;
    $('.track>div').style.width = (count / items.length) * 100 + '%';
    $('.mobile-trigger').textContent = '目录与筛选 · ' + visible.length + ' 题　' + progress + ' ▾';
    $('#rv-matches').textContent = '找到 ' + visible.length + ' 题';
    const nav = $('.directory'),
      old = nav.scrollTop;
    nav.innerHTML = Array.from(
      Map.groupBy(visible, (q) => q.id[0]),
      ([letter, rows]) =>
        '<h3>' + letter + ' · ' + esc(abilities[letter][0]) + '</h3>' + rows.map(entry).join(''),
    ).join('');
    nav.scrollTop = old;
    const active = nav.querySelector('[aria-current=true]');
    if (active) {
      const top = active.getBoundingClientRect().top - nav.getBoundingClientRect().top;
      if (top < 0 || top + active.offsetHeight > nav.clientHeight)
        nav.scrollTop += top - nav.clientHeight / 3;
    }
  }
  let visible = items;
  function render() {
    msg.textContent = '';
    inbox.dataset.act = state.page === 'reading' ? 'queue' : 'close';
    inbox.innerHTML =
      state.page === 'reading'
        ? '批注清单 <span class="index">' + notes.length + '</span>'
        : '返回 ' + state.id;
    if (state.page !== 'reading') {
      body.innerHTML = state.page === 'queue' ? queue() : preview();
      return;
    }
    if (!$('.layout'))
      body.innerHTML = '<div class="layout">' + navigation() + '<div class="workspace"></div></div>';
    visible = items.filter(matches);
    if (visible.length && !visible.includes(current())) {
      state.id = visible[0].id;
      state.tab = 0;
    }
    list(visible);
    const q = current();
    $('.workspace').innerHTML = visible.length
      ? reader(q, visible) + '<aside class="aside" aria-label="本题批注编辑区">' + write(q) + '</aside>'
      : '<section class="none"><h2>没有符合条件的题目</h2>' +
        btn('reset', '清除筛选', 'outline') +
        '</section>';
  }
  function updateHash() {
    if (window.location.hash === '#' + state.id) return;
    try {
      window.history.replaceState(null, '', '#' + state.id);
    } catch {
      msg.textContent = '浏览器限制了地址更新，仍可通过题号定位。';
    }
  }
  function jump(id, tab = 0) {
    const q = find(id);
    if (!q) return;
    if (!matches(q)) {
      filters = initialFilters();
      body.replaceChildren();
    }
    state.page = 'reading';
    state.id = id;
    state.tab = tab;
    $('.shelf')?.classList.remove('expanded');
    $('.mobile-trigger')?.setAttribute('aria-expanded', 'false');
    render();
    remember();
    updateHash();
    if (root.clientWidth <= 660 && root.clientWidth > 0) $('.reader')?.scrollIntoView({ block: 'start' });
  }
  function filter() {
    render();
    remember();
    updateHash();
  }
  function form(focus = false) {
    const side = $('.aside');
    if (!side) return;
    side.innerHTML = write(current());

    if (focus) $('#rv-text').focus();
  }
  function alertForm(message) {
    const node = $('#rv-error');
    if (!node) {
      msg.textContent = message;
      return;
    }
    node.innerHTML = '<p class="impact" style="margin-bottom:10px">' + esc(message) + '</p>';
  }
  function anchor(path, quote = '', start = 0, focus = true) {
    const q = current(),
      d = getDraft(q);
    if (!locate(q, path)) return;
    if (d.kind === 'remove' && d.body.trim()) {
      alertForm('正在填写删除理由。请先保存，或切回「建议修改」。');
      return;
    }
    d.kind = 'change';
    d.path = path;
    d.quote = quote;
    d.start = start;
    form(focus);
    remember();
  }
  function capture() {
    if (state.page !== 'reading') return;
    const s = window.getSelection();
    if (!s || s.isCollapsed || s.rangeCount !== 1) return;
    const r = s.getRangeAt(0);
    const holder = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest('[data-field]');
    const el = holder(r.startContainer);
    if (!el || !root.contains(el)) return;
    if (el !== holder(r.endContainer)) {
      alertForm('请在同一段里选一处原文。');
      return;
    }
    const quote = r.toString().trim();
    if (!quote) return;
    const before = r.cloneRange();
    before.selectNodeContents(el);
    before.setEnd(r.startContainer, r.startOffset);
    const offset = Number(el.dataset.offset) + before.toString().length + r.toString().indexOf(quote);
    if (locate(current(), el.dataset.field).raw.slice(offset, offset + quote.length) === quote)
      anchor(el.dataset.field, quote, offset, false);
  }
  function save() {
    const q = current(),
      d = getDraft(q);
    if (!d.body.trim()) return;
    if (!d.editing && notes.length >= 2000) {
      alertForm('本卷已达 2,000 条意见。请先备份并整理已保存的批注。');
      return;
    }
    if (d.kind === 'remove' && saved(q.id).some((x) => x.kind === 'remove' && x.key !== d.editing)) {
      alertForm('本题已有删除建议。可直接编辑那条批注。');
      return;
    }
    const { id, kind, path, quote, start } = d;
    const n = { id, kind, path, quote, start, body: d.body.trim() };
    if (d.editing)
      Object.assign(
        notes.find((x) => x.key === d.editing),
        n,
      );
    else {
      const used = new Set(notes.map((x) => x.key));
      let key = 1;
      while (used.has(key)) key++;
      notes.push({ ...n, key, chosen: true });
    }
    drafts.delete(q.id);
    keep.delete(q.id);
    filter();
    msg.textContent = q.id + ' 批注已' + (d.editing ? '更新' : '加入清单') + '。';
  }
  function edit(key) {
    const n = notes.find((x) => x.key === key);
    if (!n) return;
    const other = drafts.get(n.id);
    if (other?.body.trim() && other.editing !== n.key) {
      jump(n.id, locate(find(n.id), other.path).tab);
      alertForm('本题还有一条草稿。请先保存，或清空输入框再编辑其他批注。');
      return;
    }
    const { id, kind, path, quote, start, body } = n;
    if (!other || other.editing !== n.key)
      drafts.set(id, { id, kind, path, quote, start, body, editing: key });
    jump(n.id, locate(find(n.id), n.path).tab);
    $('#rv-text').focus();
  }
  root.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-act]');
    if (!b || b.disabled) return;
    msg.textContent = '';
    const q = current(),
      d = getDraft(q),
      v = b.dataset.val;
    const position = visible.indexOf(q);
    switch (b.dataset.act) {
      case 'backup':
        download('review-progress-' + volume + '.json', io.pack(snapshot()));
        break;
      case 'restore':
        $('#rv-import').click();
        break;
      case 'export':
        download('review-notes.json', io.handoff(snapshot()));
        break;
      case 'menu': {
        const expanded = $('.shelf').classList.toggle('expanded');
        b.setAttribute('aria-expanded', String(expanded));
        if (expanded) list(visible);
        break;
      }
      case 'reset':
        filters = initialFilters();
        body.replaceChildren();
        filter();
        break;
      case 'jump':
      case 'version':
        jump(v);
        break;
      case 'next':
        jump(visible[position + 1]?.id);
        break;
      case 'prev':
        jump(visible[position - 1]?.id);
        break;
      case 'tab':
        jump(q.id, Number(v));
        break;
      case 'close':
        state.page = 'reading';
        render();
        break;
      case 'queue':
      case 'peek':
        state.page = b.dataset.act === 'queue' ? 'queue' : 'preview';
        render();
        body.scrollTop = 0;
        break;
      case 'keep': {
        if (keep.has(q.id)) {
          keep.delete(q.id);
          filter();
          break;
        }
        if (hasDraft(q.id)) {
          alertForm('还有未保存的意见。请先保存批注，或清空文字再保留原题。');
          break;
        }
        drafts.delete(q.id);
        keep.add(q.id);
        const next = [...visible.slice(position + 1), ...visible.slice(0, position)].find(
          (x) => !reviewed(x),
        );
        if (next) jump(next.id);
        else if (items.every(reviewed)) {
          state.page = 'queue';
          render();
          remember();
        } else {
          filter();
          msg.textContent = '当前筛选范围已审完。可清除筛选继续。';
        }
        break;
      }
      case 'anchor': {
        if (d.kind === 'change' && d.quote && d.path === v) form(true);
        else anchor(v);
        break;
      }
      case 'unquote':
        anchor(d.path);
        break;
      case 'kind': {
        if (d.kind === v) break;
        d.kind = v;
        if (v === 'remove') {
          d.path = 'all';
          d.quote = '';
          d.start = 0;
        }
        form();
        remember();
        break;
      }
      case 'save':
        save();
        break;
      case 'revise':
        edit(Number(v));
        break;
      case 'cancel':
        drafts.delete(q.id);
        filter();
        break;
      case 'withdraw': {
        const idx = notes.findIndex((n) => n.key === Number(v));
        if (idx < 0) break;
        const n = notes[idx];
        const existing = drafts.get(n.id);
        if (existing?.editing === n.key) {
          existing.editing = 0;
          if (existing.body === n.body) drafts.delete(n.id);
        }
        notes.splice(idx, 1);
        filter();
        msg.textContent = n.id + ' 的这条批注已撤回。';
        break;
      }
    }
  });
  root.addEventListener('change', (ev) => {
    const el = ev.target;
    if (el.id === 'rv-import') {
      importFile(el.files[0]);
      el.value = '';
      return;
    }
    if (el.dataset.filter) {
      filters[el.dataset.filter] = el.value;
      filter();
      return;
    }
    if (el.id === 'rv-field') {
      const f = locate(current(), el.value);
      if (!f) return;
      const d = getDraft(current());
      d.path = f.path;
      d.quote = '';
      d.start = 0;
      if (f.path !== 'all' && f.tab !== state.tab) jump(state.id, f.tab);
      else {
        form();
        remember();
      }
    }
    if (el.dataset.check) {
      const n = notes.find((x) => x.key === Number(el.dataset.check));
      if (n) {
        n.chosen = el.checked;
        render();
        remember();
        $('[data-check="' + n.key + '"]')?.focus({ preventScroll: true });
      }
    }
  });
  root.addEventListener('input', (ev) => {
    if (ev.target.id === 'rv-search') {
      filters.search = ev.target.value;
      filter();
      return;
    }
    if (ev.target.id !== 'rv-text') return;
    msg.textContent = '';
    const d = getDraft(current());
    const wasDraft = hasDraft(state.id);
    d.body = ev.target.value;
    $('#rv-error').textContent = '';
    $('#rv-count').textContent = d.body.length + ' / 600';
    $('[data-act="save"]').disabled = !d.body.trim();
    if (wasDraft !== hasDraft(state.id)) list(visible);
    remember();
  });
  root.addEventListener('pointerup', (ev) => {
    if (ev.target.closest('[data-field]')) window.requestAnimationFrame(capture);
  });
  root.addEventListener('keyup', (ev) => {
    if (ev.shiftKey && ev.key.startsWith('Arrow')) capture();
    if (ev.target.id === 'rv-text' && (ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') save();
  });
  function address() {
    const id = window.location.hash.slice(1).replace(/^040-/u, '').toUpperCase();
    return find(id)?.id;
  }
  window.addEventListener('hashchange', () => jump(address()));
  restore();
  const deepLink = address();
  if (deepLink && deepLink !== state.id) {
    state.id = deepLink;
    state.tab = 0;
  }
  render();
}
