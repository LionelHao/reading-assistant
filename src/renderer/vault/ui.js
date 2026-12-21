const shapes = {
  book: 'M3 5q5-2 9 1 4-3 9-1v15q-5-2-9 1-4-3-9-1ZM12 6v15',
  library: 'M4 4v16m4-16v16m4-16v16m3-15 5 14',
  vault: 'M3 5h7l2 3h9v12H3zM3 11h18',
  edit: 'M14 6l4 4m-14 10 5-1L21 7l-4-4L5 15Z',
  graph:
    'M10 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M3 18a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0M16 17a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0M11 7 6 15m7-8 5 8M8 18h8',
  calendar: 'M4 5h16v16H4zM8 3v4m8-4v4M4 10h16M8 14h2m3 0h2m-7 3h2',
  note: 'M5 3h10l4 4v14H5ZM14 3v6h5M8 13h8M8 17h6',
  quick: 'M12 3H4v17h16v-8M14 4l5 5m-9 2 7-8 4 4-8 8-4 1Z',
  back: 'M15 5l-7 7 7 7',
  forward: 'M9 5l7 7-7 7',
  plus: 'M5 12h14m-7-7v14',
  minus: 'M5 12h14',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  expand: 'M14 4h6v6M20 4l-6 6M4 14v6h6m-6 0 6-6',
  close: 'M5 5l14 14M19 5 5 19',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  link: 'M10 14l4-4m-5 0 4-5a4 4 0 0 1 6 6l-2 2M7 11l-2 2a4 4 0 0 0 6 6l4-5',
  target: 'M4 12a8 8 0 1 0 16 0 8 8 0 1 0-16 0M12 1v6m0 10v6M1 12h6m10 0h6',
  clock: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M12 7v5l3 2',
  check: 'M4 12l5 5L20 6',
  inbox: 'M3 13l3-9h12l3 9v7H3zM3 13h6l1 3h4l1-3h6',
};
const icon = (k) =>
  k
    ? '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
      shapes[k] +
      '"/></svg>'
    : '';
const esc = (v) =>
  String(v)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const line = String.fromCharCode(10),
  dot = ' · ';
const btn = (a, label, k = '', cls = '', attr = '') =>
  '<button type="button" class="' +
  cls +
  '" data-a="' +
  esc(a) +
  '" ' +
  attr +
  '>' +
  icon(k) +
  label +
  '</button>';
const tool = (a, k, t, off = false) =>
  btn(a, '', k, '', 'aria-label="' + t + '" title="' + t + '"' + (off ? ' disabled' : ''));
export { icon, esc, btn, tool, line, dot };
export const types = [
  '知识笔记',
  '日记',
  '收件箱',
  '阅读资料与讨论',
  '项目',
  '持续领域',
  '主题与索引',
  '规范与模板',
];
export const paths = [
  '30-Knowledge',
  'Daily',
  '00-Inbox',
  '20-Areas/阅读',
  '10-Projects',
  '20-Areas（除阅读）',
  '50-Atlas',
  '90-Meta + 根目录',
];
export const symbols = ['note', 'calendar', 'inbox', 'book', 'vault', 'target', 'graph', 'library'];
export const colors = ['green', 'warm', 'wine', 'sky', 'project', 'areas', 'atlas', 'dim'];
export const order = [2, 1, 4, 3, 5, 0, 6, 7];
export const quickPath = '00-Inbox/随手记.md';
export const indexPath = '50-Atlas/_index.md';
export const journal = (notes) =>
  notes
    .map((n, i) => ({ date: n.date, type: n.type, i }))
    .filter((n) => n.type === 1 && /^\d{4}-\d\d-\d\d$/u.test(n.date))
    .sort((a, b) => b.date.localeCompare(a.date));
export const plain = (t) =>
  t
    .replace(/\[\[([^[\]]+)\]\]/gu, (m, s) => s.split('|').at(-1))
    .replace(/^(#+ |[-*>] )/u, '')
    .replaceAll('**', '');
export const first = (n) =>
  n.body.split(line).find((s) => s.trim() && !s.startsWith('#') && !s.startsWith('|')) ||
  n.body.split(line)[0] ||
  n.sub;
export const label = (n, max = 12) => esc(n.title.length > max ? n.title.slice(0, max - 1) + '…' : n.title);
export const color = (n) => 'var(--' + colors[n.type] + ')';
export const near = (n) => [...new Set([...n.incoming, ...n.links])];
export const address = (n) => n.path.replace(/\.md$/iu, '');
export const bar = (title, tools = '') =>
  '<div class="row bar">' +
  tool('back', 'back', '返回上一页') +
  tool('forward', 'forward', '前进') +
  '<span class="crumb">' +
  esc(title) +
  '</span><span class="push"></span>' +
  tools +
  '</div>';

export function ref(notes, i, action = 'open', origin = -1) {
  const n = notes[i],
    t = notes[origin];
  let excerpt = first(n);
  if (t)
    excerpt =
      n.body
        .split(line)
        .find((s) => (action === 'origin' ? s.includes('[[' + address(t) + '|') : s.includes(t.title))) ||
      excerpt;
  const text = plain(excerpt),
    start = t ? Math.max(text.indexOf(t.title) - 12, 0) : 0,
    part = esc(text.slice(start, start + 66));
  const fixed = t ? part.replace(esc(t.title), () => '<mark>' + esc(t.title) + '</mark>') : part;
  return btn(
    action + ':' + i,
    '<b><i class="dot" style="--node:' +
      color(n) +
      '"></i>' +
      label(n, action === 'result' ? 44 : 23) +
      '</b><span>' +
      (action === 'result' ? esc(n.path) : fixed + (text.length > start + 66 ? '…' : '')) +
      '</span>',
    '',
    'ref',
    'title="' + esc(n.path) + '" aria-label="' + esc(n.title) + '"',
  );
}

export function modal(el, title, body, cls = '') {
  const dialog = el.ownerDocument.createElement('dialog');
  dialog.className = 'dialog ' + cls;
  dialog.setAttribute('aria-label', title);
  dialog.innerHTML =
    '<div class="row"><h2>' +
    esc(title) +
    '</h2><span class="push"></span>' +
    tool('close', 'close', '关闭') +
    '</div>' +
    body;
  el.querySelector('.dialog')?.remove();
  el.append(dialog);
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    dialog.querySelector('[data-a="close"]')?.click();
  });
  if (dialog.showModal) dialog.showModal();
  else dialog.setAttribute('open', '');
  return dialog;
}

export function find(notes, q, recent, body = false) {
  const term = q.toLowerCase().trim();
  if (!term) return recent;
  return notes
    .flatMap((n, i) =>
      n.title.toLowerCase().includes(term) ||
      n.path.toLowerCase().includes(term) ||
      (body && n.body.toLowerCase().includes(term))
        ? [i]
        : [],
    )
    .sort(
      (a, b) =>
        Number(notes[b].title.toLowerCase().includes(term)) -
        Number(notes[a].title.toLowerCase().includes(term)),
    );
}
