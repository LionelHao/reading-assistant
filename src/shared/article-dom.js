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
  return {selection,locate};
})();
