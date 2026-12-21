import MarkdownIt from '../../../node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';
import { bar, btn, tool, icon, types, symbols, esc, ref, quickPath, address } from './ui.js';

// Resolve links only against the host's catalog. Neither HTML nor images in the vault
// may cause requests, navigate the window, or create interactive app controls.
const markdown = new MarkdownIt({ html: false, breaks: true });
const rules = markdown.renderer.rules;
rules.link_open = () => '<span>';
rules.link_close = () => '</span>';
rules.image = (tokens, i) => esc(tokens[i].content);
markdown.inline.ruler.before('link', 'vaultLink', (state, silent) => {
  if (!state.src.startsWith('[[', state.pos)) return false;
  const end = state.src.indexOf(']]', state.pos + 2);
  if (end < 0 || end + 2 > state.posMax) return false;
  const text = state.src.slice(state.pos + 2, end);
  if (/[\n[\]]/u.test(text)) return false;
  if (!silent) state.push('vaultLink', '', 0).content = text;
  state.pos = end + 2;
  return true;
});
rules.vaultLink = (tokens, i, _options, env) => {
  const [key, alias] = tokens[i].content.split('|');
  const target = env.targets.get(key.replace(/\\$/u, ''));
  const title = esc(alias || key);
  if (target === undefined) return title;
  const pin = target === env.origin && !env.marked;
  if (pin) env.marked = true;
  return btn('open:' + target, title, '', 'jump' + (pin ? ' pinpoint' : ''));
};
const textRule = rules.text;
rules.text = (tokens, i, options, env, renderer) => {
  const html = textRule(tokens, i, options, env, renderer);
  if (!env.mention || env.marked || !tokens[i].content.includes(env.mention)) return html;
  env.marked = true;
  const term = esc(env.mention);
  return html.replace(term, () => '<mark class="pinpoint">' + term + '</mark>');
};

export function sheet(data, view) {
  const notes = data.rows,
    i = view.id,
    n = notes[i],
    diary = n.type === 1;
  const env = {
    targets: new Map(n.links.map((j) => [address(notes[j]), j])),
    origin: view.origin,
    mention: view.mention ? notes[view.origin]?.title : '',
  };
  // Table splitting happens before inline parsing. Escape only the normalized
  // alias separator so links remain in one cell.
  const body = markdown.render(n.body.replace(/\[\[([^[\]\n|]+)\|/gu, '[[$1\\|'), env);
  const files = data.attachments.flatMap((f, k) =>
    f.incoming.includes(i)
      ? [
          btn(
            'file:' + k,
            '关联原件 · ' + esc(f.title.slice(0, 23)) + ' (' + f.incoming.length + ')',
            'link',
            'outline',
            'title="' + esc(f.path) + '"',
          ),
        ]
      : [],
  );
  return (
    '<div class="work">' +
    bar(
      types[n.type] + '　/　' + n.sub,
      tool('local', 'graph', '局部关系图') +
        (n.path === quickPath ? btn('quick', '追加', 'plus', 'outline') : '') +
        (n.readOnly ? '' : btn('edit', diary ? '续写' : '编辑', 'edit', 'outline')),
    ) +
    '<div class="sheet"><h1>' +
    esc(n.title) +
    '</h1><div class="meta row">' +
    icon(symbols[n.type]) +
    esc(n.date || n.sub) +
    (n.readOnly ? ' · 只读' : '') +
    '</div>' +
    (files.length ? '<div class="row chips">' + files.join('') + '</div>' : '') +
    '<article class="copy">' +
    (body || '<p class="empty">这篇笔记暂无正文。</p>') +
    '</article></div></div>'
  );
}

export function related(notes, view) {
  const i = view.id,
    tab = view.tab,
    n = notes[i],
    key = n.title;
  const mentions =
    key.length < 2
      ? []
      : notes.flatMap((s, j) =>
          j !== i && !s.links.includes(i) && s.body.replace(/\[\[[^\]]+\]\]/gu, '').includes(key) ? [j] : [],
        );
  const groups = { in: n.incoming, out: n.links, plain: mentions };
  const ids = groups[tab];
  return (
    '<aside class="rail"><div class="row"><h3>局部关系图</h3><span class="push"></span>' +
    tool('local', 'expand', '展开局部关系图') +
    '</div><div class="mini"></div><div class="line-tabs row">' +
    Object.entries({ in: '反链', out: '出链', plain: '未链接' })
      .map(([k, t]) =>
        btn(
          'tab:' + k,
          t + ' ' + groups[k].length,
          '',
          tab === k ? 'sel' : '',
          'aria-pressed="' + (tab === k) + '"',
        ),
      )
      .join('') +
    '</div>' +
    (ids
      .map((j) =>
        ref(notes, j, tab === 'in' ? 'origin' : tab === 'plain' ? 'mention' : 'open', tab === 'out' ? -1 : i),
      )
      .join('') || '<p class="empty">没有找到对应记录。</p>') +
    '</aside>'
  );
}
