// Offsets are UTF-16 positions in the saved article's DOM text, on either reader.
globalThis.ReadingArticle = (() => {
  function index(root) {
    const walker = root.ownerDocument.createTreeWalker(root, 4);
    const nodes = [];
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.length) continue;
      nodes.push({node, start:text.length});
      text += node.data;
    }
    return {nodes,text};
  }

  function selection(root, range) {
    if (!range || range.collapsed || !root.contains(range.commonAncestorContainer)) return null;
    const prefix = root.ownerDocument.createRange();
    prefix.selectNodeContents(root);
    prefix.setEnd(range.startContainer,range.startOffset);
    const text = range.toString(), start = prefix.toString().length, end = start + text.length;
    if (!text.trim()) return null;
    const all = root.textContent;
    return {text,start,end,sourcePrefix:all.slice(Math.max(0,start-80),start),sourceSuffix:all.slice(end,end+80)};
  }

  const fold = s => s.normalize('NFKC').replace(/\s+/gu,'');
  function locate(root, ref) {
    if (!ref?.text) return null;
    const {nodes,text} = index(root);
    let start = ref.start, end = ref.end ?? (start + ref.text.length);
    if (!Number.isSafeInteger(start) || start < 0 || end > text.length || end <= start ||
        fold(text.slice(start,end)) !== fold(ref.text)) {
      let raw = 0, flat = '';
      const starts = [], ends = [];
      for (const char of text) {
        const normalized = fold(char);
        flat += normalized;
        for (let i=0; i<normalized.length; i++) { starts.push(raw); ends.push(raw+char.length); }
        raw += char.length;
      }
      const needle = fold(ref.text), prefix = fold(ref.sourcePrefix || ''), suffix = fold(ref.sourceSuffix || '');
      if (!needle) return null;
      let best = -1, chosen = -1;
      for (let i=flat.indexOf(needle); i>=0; i=flat.indexOf(needle,i+1)) {
        const score = Number(Boolean(prefix) && flat.slice(Math.max(0,i-prefix.length),i)===prefix) +
          Number(Boolean(suffix) && flat.startsWith(suffix,i+needle.length));
        if (score > best) { best=score; chosen=i; }
        else if (score===best) chosen=-1;
      }
      if (chosen < 0) return null;
      start=starts[chosen]; end=ends[chosen+needle.length-1];
    }
    const first = nodes.find(p=>start < p.start+p.node.length);
    const last = nodes.find(p=>end <= p.start+p.node.length);
    if (!first || !last) return null;
    const range=root.ownerDocument.createRange();
    range.setStart(first.node,start-first.start);
    range.setEnd(last.node,end-last.start);
    return range;
  }
  // Generated whitespace isn't included by native copying. Expand only gaps
  // inside the selection, without changing the indexed text used for anchors.
  function formattedCode(range) {
    const content = range.cloneContents();
    const gaps = content.querySelectorAll('[data-space]');
    if (!gaps.length) return null;
    for (const gap of gaps) {
      const space = gap.dataset.space;
      if (!/^[ \t\n]*$/u.test(space)) return null;
      const separator = gap.hasAttribute('data-paragraph') && gap.closest('pre')?.previousSibling;
      gap.replaceWith((separator ? '\n\n' : '') + space);
    }
    return content.textContent;
  }

  globalThis.document?.addEventListener('copy', event => {
    const selection = event.currentTarget.getSelection();
    if (!event.clipboardData || selection?.rangeCount !== 1 || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const parent = node.nodeType === 1 ? node : node.parentElement;
    if (!parent?.closest('.source-epub, #saved-article.epub')) return;
    const text = formattedCode(range);
    if (text === null) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  });

  // Code gaps paint only whitespace. Keep the corresponding canonical characters
  // in the DOM for ranges, including the two separators between old br paragraphs.
  function appendCode(root, value, layout) {
    if (!layout || typeof layout.continued !== 'boolean' || !Array.isArray(layout.gaps)) return null;
    const doc = root.ownerDocument;
    const prefix = value.startsWith('\n\n') ? '\n\n' : '';
    const text = value.slice(prefix.length);
    const prior = root.lastElementChild;
    const join = layout.continued && prior?.matches('pre.epub-code');
    const pre = join ? prior : doc.createElement('pre');
    const code = join ? prior.firstElementChild : doc.createElement('code');
    const content = doc.createDocumentFragment();
    function gap(space, original) {
      const node = doc.createElement('span');
      node.dataset.space = space;
      if (original === prefix && prefix && !join) node.dataset.paragraph = '';
      if (original) {
        const source = doc.createElement('span');
        source.hidden = true;
        source.textContent = original;
        node.append(source);
      }
      content.append(node);
    }
    let cursor = 0;
    let leading = join ? '\n' : '';
    let last = -1;
    for (const entry of layout.gaps) {
      const at = entry?.at;
      if (!Number.isSafeInteger(at) || at <= last || (at && text[at] !== ' ') ||
          typeof entry.space !== 'string' || !/^[ \t\n]+$/u.test(entry.space)) return null;
      last = at;
      if (at === 0) {
        leading += entry.space;
        continue;
      }
      if (!cursor && (prefix || leading)) gap(leading, prefix);
      content.append(text.slice(cursor, at));
      gap(entry.space, ' ');
      cursor = at + 1;
    }
    if (!cursor && (prefix || leading)) gap(leading, prefix);
    content.append(text.slice(cursor));
    code.append(content);
    if (!join) {
      pre.className = 'epub-code';
      pre.append(code);
      root.append(pre);
    }
    return pre;
  }
  return {selection,locate,appendCode};
})();
