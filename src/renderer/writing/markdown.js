import MarkdownIt from '../../../node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';

const markdown = new MarkdownIt({ html: false, breaks: true });
const manuscripts = new WeakMap();
const rules = markdown.renderer.rules;
rules.link_open = () => '<span>';
rules.link_close = () => '</span>';
rules.image = (tokens, index, options, env, renderer) =>
  markdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children, options, env));

// Temporary markers associate the actual DOM text nodes with verified UTF-16 offsets.
// The renderer escapes manuscript text before putting it inside the markers.
const renderText = rules.text;
rules.text = (tokens, index, options, env, renderer) => {
  const html = renderText(tokens, index, options, env, renderer);
  const offset = env.offsets.get(tokens[index]);
  return offset === undefined ? html : '<span data-writing-offset="' + offset + '">' + html + '</span>';
};

function mapInline(token, body, starts, offsets) {
  const [first, limit] = token.map;
  const lines = token.content.split('\n');
  const positions = [];
  if (first + lines.length > limit) return;
  for (const [i, line] of lines.entries()) {
    const start = starts[first + i];
    const raw = body.slice(start, starts[first + i + 1]);
    const offset = raw.indexOf(line);
    if (offset < 0 || offset !== raw.lastIndexOf(line)) return;
    positions.push(start + offset);
  }

  // Reconstruct the entire inline token before trusting any of its runs. A decoded
  // entity or a hidden link target can otherwise match unrelated literal text.
  const mapped = [];
  let line = 0,
    column = 0;
  for (const child of token.children) {
    if (child.type === 'softbreak') {
      if (column !== lines[line].length || ++line >= lines.length) return;
      column = 0;
      continue;
    }
    let raw;
    if (child.type === 'text') {
      raw = child.content;
      if (raw) mapped.push([child, positions[line] + column]);
    } else if (/^(?:strong|em|s)_(?:open|close)$/u.test(child.type)) {
      raw = child.markup;
    } else if (child.type === 'code_inline') {
      raw = child.markup + child.content + child.markup;
    } else return;
    if (!lines[line].startsWith(raw, column)) return;
    column += raw.length;
  }
  if (line !== lines.length - 1 || column !== lines[line].length) return;
  for (const [child, offset] of mapped) offsets.set(child, offset);
}

export function renderManuscript(element, body) {
  const starts = [0];
  for (const match of body.matchAll(/\r\n?|\n/gu)) starts.push(match.index + match[0].length);
  const env = { offsets: new Map() };
  const tokens = markdown.parse(body, env);
  const blocks = [];
  for (const token of tokens) {
    if (!token.map) continue;
    if (token.type === 'inline') mapInline(token, body, starts, env.offsets);
    else if (token.nesting >= 0 && !token.hidden) {
      token.attrSet('data-writing-block', String(blocks.length));
      blocks.push({ start: starts[token.map[0]], end: starts[token.map[1]] ?? body.length });
    }
  }
  element.innerHTML = markdown.renderer.render(tokens, markdown.options, env);
  const runs = new Map();
  for (const marker of element.querySelectorAll('[data-writing-offset]')) {
    const node = marker.firstChild;
    const start = Number(marker.dataset.writingOffset);
    if (node?.nodeType === 3 && !node.nextSibling && body.startsWith(node.data, start))
      runs.set(node, { start, end: start + node.length, text: node.data });
    marker.replaceWith(...marker.childNodes);
  }
  manuscripts.set(element, { body, blocks, runs });
}

// 仅用于进入编辑器后放置光标。无法逐字映射时落到相应段首，不参与选文改写。
export function manuscriptCaret(element, offset) {
  const page = manuscripts.get(element);
  if (!page || offset < 0) return 0;
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (offset < node.length && node.data.trim()) {
      const run = page.runs.get(node);
      if (run && run.text === node.data) return run.start + offset;
      const block = node.parentElement.closest('[data-writing-block]');
      return page.blocks[block?.dataset.writingBlock]?.start ?? 0;
    }
    offset = Math.max(0, offset - node.length);
  }
  return page.body.length;
}

function boundary(node, offset, end) {
  if (node.nodeType === 3) return { node, offset };
  let current = node.childNodes[offset - Number(end)];
  while (current && current.nodeType !== 3) current = end ? current.lastChild : current.firstChild;
  if (current) return { node: current, offset: end ? current.length : 0 };
}

export function manuscriptSelection(element) {
  const page = manuscripts.get(element);
  if (!page || !element.isConnected) return null;
  const selection = element.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  if (!element.contains(range.commonAncestorContainer)) return null;
  const text = selection.toString();
  if (!text.trim()) return null;
  const first = boundary(range.startContainer, range.startOffset, false);
  const last = boundary(range.endContainer, range.endOffset, true);
  if (first && last && first.node === last.node && text.isWellFormed()) {
    const run = page.runs.get(first.node);
    if (run && first.node.data === run.text) {
      const start = run.start + first.offset;
      const end = run.start + last.offset;
      if (page.body.slice(start, end) === text) return { start, end, text, exact: true };
    }
  }

  // Retain a coarse source extent for discussion, never for an automatic replacement.
  const block = (node) =>
    page.blocks[node?.parentElement?.closest('[data-writing-block]')?.dataset.writingBlock];
  const start = block(first?.node)?.start ?? 0;
  const end = block(last?.node)?.end ?? page.body.length;
  return start < end ? { start, end, text, exact: false } : null;
}

export function manuscriptRange(element, anchor) {
  const page = manuscripts.get(element);
  if (!page || !anchor?.exact) return null;
  const { start, end, text } = anchor;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > page.body.length ||
    page.body.slice(start, end) !== text ||
    !text.isWellFormed()
  )
    return null;
  for (const [node, run] of page.runs) {
    if (run.start <= start && end <= run.end && element.contains(node) && node.data === run.text) {
      const range = element.ownerDocument.createRange();
      range.setStart(node, start - run.start);
      range.setEnd(node, end - run.start);
      return range;
    }
  }
  return null;
}
