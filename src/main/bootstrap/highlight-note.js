import MarkdownIt from 'markdown-it';
import { JSDOM } from 'jsdom';

// Keep the visible text in sync with vault/reading.js. Markdown is data, never a source of HTML.
const markdown = new MarkdownIt({ html: false, breaks: true });
const rules = markdown.renderer.rules;
rules.link_open = () => '<span>';
rules.link_close = () => '</span>';
rules.image = (tokens, i) => markdown.utils.escapeHtml(tokens[i].content);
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
rules.vaultLink = (tokens, i) => {
  const [key, alias] = tokens[i].content.split('|');
  return markdown.utils.escapeHtml(alias || key);
};

const breaks = (value) => value.split('\n').length - 1;
function mismatch() {
  throw Error('无法核对项目文档的版本或原文行号，请打开对应版本重新划线。');
}

function indexLines(row) {
  // Frontmatter and the first title are stripped. Link rewriting preserves line count, not byte length.
  const raw = row.raw.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  if (!row.body) mismatch();
  const first = 1 + breaks(raw) - breaks(row.body);
  if (first < 1) mismatch();
  const env = {};
  const tokens = markdown.parse(row.body.replace(/\[\[([^[\]\n|]+)\|/gu, '[[$1\\|'), env);
  let tableRow;
  for (const [i, token] of tokens.entries()) {
    if (token.type === 'tr_open') tableRow = token.map;
    if (token.type === 'tr_close') tableRow = undefined;
    if (token.type === 'inline') {
      // Table cells inherit their row. Tight lists omit the enclosing paragraph tags.
      token.map ??= tableRow;
      token.children.unshift({ type: 'html_inline', content: '<span data-source="' + i + '">' });
      token.children.push({ type: 'html_inline', content: '</span>' });
    } else if (token.type === 'fence' || token.type === 'code_block') {
      token.attrSet('data-source', String(i));
    }
  }
  const root = JSDOM.fragment(markdown.renderer.render(tokens, markdown.options, env));
  const text = root.textContent;
  const lines = new Uint32Array(text.length);
  const walker = root.ownerDocument.createTreeWalker(root, 4);
  let block;
  let line = 0;
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement?.closest('[data-source]');
    if (parent !== block) {
      block = parent;
      line = 0;
      const token = block && tokens[Number(block.dataset.source)];
      // Multiline inline code and hidden link destinations can swallow newlines. Never guess.
      if (token?.map && breaks(block.textContent) === breaks(token.content))
        line = first + token.map[0] + Number(token.type === 'fence');
    }
    for (let i = 0; i < node.length; i++) {
      if (node.data[i] === '\n' && line) line++;
      else lines[offset] = line;
      offset++;
    }
  }
  return { text, lines };
}

export function locateNote(row, mark) {
  if (!row.path.startsWith('10-Projects/')) return;
  if (row.path !== mark.sourceId || row.oid !== mark.version || !/^[a-f0-9]{40}$/u.test(row.sha)) mismatch();
  const { text, lines } = indexLines(row);
  const ranges = [];
  for (const part of mark.parts) {
    if (
      part.page != null ||
      !Number.isSafeInteger(part.start) ||
      !Number.isSafeInteger(part.end) ||
      part.end > text.length ||
      part.start < 0 ||
      !part.text.isWellFormed() ||
      text.slice(part.start, part.end) !== part.text
    )
      mismatch();
    let from;
    let to;
    for (let i = part.start; i < part.end; i++) {
      if (/\s/u.test(text[i])) continue;
      if (!lines[i]) mismatch();
      from ??= lines[i];
      to = lines[i];
    }
    if (!from || !to) mismatch();
    ranges.push('L' + from + '-L' + to);
  }
  if (!ranges.length) mismatch();
  return { commit: row.sha, locator: [...new Set(ranges)].join(',') };
}
