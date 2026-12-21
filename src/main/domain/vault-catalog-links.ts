import type { VaultRow } from './vault-catalog.ts';

type Target = { path: string; note?: number };
const key = (name: string) => name.normalize('NFC').toLowerCase();
const leaf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const address = (path: string) => path.replace(/\.md$/iu, '');
const supported = /\.(?:txt|html?|base|pdf|epub|jpe?g|png|webp|gif|svg|mp3|mp4|m4a|wav|mov)$/iu;

// Collapse only relative path components; no filesystem access and no escaping the vault root.
function relative(directory: string[], value: string) {
  const parts = [...directory];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return '';
      parts.pop();
    } else parts.push(part);
  }
  return parts.join('/');
}

function linkIndex(rows: VaultRow[], names: string[][], paths: string[]) {
  const exact = new Map<string, Target>();
  const folded = new Map<string, Target | null>();
  const aliases = new Map<string, Target | null>();
  const add = (map: typeof aliases, name: string, target: Target) => {
    if (!name) return;
    const k = key(name);
    map.set(k, map.has(k) && map.get(k) !== target ? null : target);
  };
  function register(target: Target, labels: string[]) {
    exact.set(target.path, target);
    add(folded, target.path, target);
    for (const label of labels) add(aliases, label, target);
  }
  rows.forEach((row, note) => register({ path: row.path, note }, names[note]));
  for (const path of new Set(paths)) {
    if (supported.test(path) && !exact.has(path)) register({ path }, [leaf(path)]);
  }
  const find = (path: string) => exact.get(path) ?? folded.get(key(path)) ?? undefined;
  const lookup = (path: string) => find(path) ?? find(path + '.md');
  return (source: string, destination: string, wiki: boolean) => {
    let value = destination.split('#')[0].trim();
    try {
      value = decodeURIComponent(value);
    } catch (error) {
      if (error instanceof URIError) return;
      throw error;
    }
    if (!value || /^(?:[a-z][\w+.-]*:|\/\/)|[\\\p{Cc}]/iu.test(value)) return;
    const root = relative([], value);
    if (value.startsWith('/')) return lookup(root);
    const local = relative(source.split('/').slice(0, -1), value);
    if (!local) return;
    if (value.startsWith('./') || value.startsWith('../')) return lookup(local);
    // Wikilinks may carry paths from the vault root. Markdown paths are document-relative.
    const found = wiki ? (lookup(root) ?? lookup(local)) : (lookup(local) ?? lookup(root));
    if (found || value.includes('/')) return found;
    return aliases.get(key(address(value))) ?? undefined;
  };
}

type Convert = (destination: string, label: string, wiki: boolean) => string;
const literal = (text: string) => text.replaceAll('[[', '[\u200b[');
const inline =
  /\\\[|`+|<!--|!?\[\[([^\[\]\n]+)\]\]|!?\[([^\[\]\n]*)\]\((<[^>\n]*>|(?:[^()\n]|\([^()\n]*\))*)\)/gu;

// Display only. Keep code and escaped brackets readable without letting the UI re-parse
// their literal wikilinks as navigation. The editor always gets the untouched raw text.
function render(body: string, convert: Convert) {
  let fence = '',
    comment = false;
  const lines = body.split('\n');
  return lines
    .map((line) => {
      if (fence) {
        const trimmed = line.trim();
        if (trimmed.startsWith(fence) && !trimmed.replaceAll(fence[0], '')) fence = '';
        return literal(line);
      }
      if (!comment) {
        fence = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1] ?? '';
        if (fence || /^(?: {4}|\t)/u.test(line)) return literal(line);
      }
      let at = 0,
        out = '';
      while (at < line.length) {
        if (comment) {
          const end = line.indexOf('-->', at);
          if (end === -1) break;
          comment = false;
          at = end + 3;
        }
        inline.lastIndex = at;
        const match = inline.exec(line);
        if (!match) return out + literal(line.slice(at));
        out += literal(line.slice(at, match.index));
        at = inline.lastIndex;
        const [token, wiki, label, target] = match;
        if (token === '<!--') comment = true;
        else if (token.startsWith('`')) {
          const end = line.indexOf(token, at);
          if (end < 0) out += token;
          else {
            out += literal(line.slice(match.index, end + token.length));
            at = end + token.length;
          }
        } else if (wiki !== undefined) {
          const [dest, ...name] = wiki.split('|');
          // Obsidian escapes the alias separator in Markdown tables.
          out += convert(name.length ? dest.trim().replace(/\\$/u, '') : dest.trim(), name.join(' '), true);
        } else if (target !== undefined) {
          const dest = target
            .trim()
            .replace(/\s+(?:"[^"]*"|'[^']*')$/u, '')
            .replace(/^<(.*)>$/u, '$1');
          out += convert(dest, label, false);
        } else out += '[\u200b';
      }
      return out;
    })
    .join('\n');
}

export function linkVaultRows(rows: VaultRow[], names: string[][], paths: string[]) {
  const resolve = linkIndex(rows, names, paths);
  const attached = new Map<string, Set<number>>();
  rows.forEach((row, i) => {
    const links = new Set<number>();
    row.body = render(row.body, (dest, caption, wiki) => {
      const target = resolve(row.path, dest, wiki);
      const label = (caption.trim() || leaf(dest.split('#')[0]) || '原文').replace(/[\[\]|]/gu, ' ');
      if (!target) return label;
      const j = target.note;
      if (j === undefined) {
        const from = attached.get(target.path) ?? new Set<number>();
        from.add(i);
        attached.set(target.path, from);
        return label;
      }
      if (j === i || /[\[\]|#\p{Cc}]/u.test(target.path)) return label;
      links.add(j);
      return '[[' + address(target.path) + '|' + label + ']]';
    });
    row.links = [...links];
    for (const j of links) rows[j].incoming.push(i);
  });
  return [...attached.keys()].sort().map((path) => {
    const name = leaf(path),
      dir = path
        .split('/')
        .at(-2)
        ?.replace(/-[\da-f]{12}$/iu, '');
    const title =
      dir && (/^(?:原文|正文|全文|原始)\./u.test(name) || path.includes('/阅读/书籍/'))
        ? dir + ' · ' + name
        : name;
    return { path, title, type: 8, incoming: [...(attached.get(path) ?? [])], links: [] };
  });
}
