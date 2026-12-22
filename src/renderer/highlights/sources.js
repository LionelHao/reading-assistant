// Only application code can register a readable source. Imported Markdown is not a command channel.
const bindings = new WeakMap();
const installed = new WeakMap();
export function bindSource(node, source, actions = {}) {
  if (!node || !source.sourceId) return;
  bindings.set(node, { source, ...actions });
  node.dataset.highlightSource = source.kind;
  installed.get(node.ownerDocument)?.schedule();
}
export function unbindSource(node) {
  if (!bindings.delete(node)) return;
  delete node.dataset.highlightSource;
  installed.get(node.ownerDocument)?.schedule();
}

function sameSource({ source }, mark) {
  return (
    source.kind === mark.kind &&
    source.sourceId === mark.sourceId &&
    source.version === mark.version &&
    source.turnId === mark.turnId
  );
}

// Walk rather than wrapping text nodes so Markdown links, selection anchors and rewrite checks remain intact.
export function rangeOf(node, part) {
  if (node.textContent.slice(part.start, part.end) !== part.text) return;
  const doc = node.ownerDocument;
  const walker = doc.createTreeWalker(node, 4);
  const range = doc.createRange();
  let offset = 0;
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const end = offset + text.length;
    if (part.start >= offset && part.start < end) range.setStart(text, part.start - offset);
    if (part.end <= end) {
      range.setEnd(text, part.end - offset);
      if (range.toString() === part.text) return range;
      return;
    }
    offset = end;
  }
}

function containerAt(node) {
  return (node.nodeType === 3 ? node.parentElement : node)?.closest?.('[data-highlight-source]');
}
function eligible(node) {
  return (
    node && bindings.has(node) && !node.closest('[hidden],[inert],input,textarea,[contenteditable="true"]')
  );
}

export function attachSources(ui) {
  let queued = false,
    down = false,
    timer,
    pressed,
    skipClick = false;
  const style = elStyle();
  function elStyle() {
    const node = document.createElement('style');
    document.head.append(node);
    return node;
  }
  const keys = [];
  let ranges = [];
  function paint() {
    queued = false;
    const colors = new Map();
    ranges = [];
    for (const node of document.querySelectorAll('[data-highlight-source]')) {
      const binding = bindings.get(node);
      if (!binding) continue;
      for (const mark of ui.current().marks) {
        if (mark.unavailable || mark.retired || mark.thoughtOnly || !sameSource(binding, mark)) continue;
        const parts = binding.toDisplay ? binding.toDisplay(mark) : mark.parts;
        for (const part of parts) {
          const range = rangeOf(node, part);
          if (!range) continue;
          ranges.push({ node, range, id: mark.id });
          const hex = ui.color(mark.color);
          if (!colors.has(hex)) colors.set(hex, []);
          colors.get(hex).push(range);
        }
      }
    }
    const registry = window.CSS?.highlights;
    if (!registry || !window.Highlight) return;
    keys.forEach((k) => registry.delete(k));
    keys.length = 0;
    const rules = [];
    for (const [hex, items] of colors) {
      const key = 'personal-mark-' + keys.length;
      keys.push(key);
      registry.set(key, new window.Highlight(...items));
      rules.push(
        '::highlight(' + key + '){background-color:' + hex + '48;text-decoration:underline ' + hex + ' 2px;}',
      );
    }
    style.textContent = rules.join('\n');
  }
  function schedule() {
    if (!queued) {
      queued = true;
      queueMicrotask(paint);
    }
  }
  installed.set(document, { schedule });
  function save() {
    const selection = window.getSelection();
    if (down || !selection || selection.isCollapsed || selection.rangeCount !== 1) return;
    const range = selection.getRangeAt(0);
    const node = containerAt(range.commonAncestorContainer);
    if (
      !eligible(node) ||
      containerAt(range.startContainer) !== node ||
      containerAt(range.endContainer) !== node
    )
      return;
    const pre = document.createRange();
    pre.selectNodeContents(node);
    pre.setEnd(range.startContainer, range.startOffset);
    const start = pre.toString().length;
    const text = range.toString();
    if (!text.trim() || !text.isWellFormed() || !node.textContent.startsWith(text, start)) return;
    const binding = bindings.get(node);
    const part = { text, start, end: start + text.length };
    const parts = binding.toSource ? binding.toSource(part) : [part];
    if (!parts?.length) return;
    const mark = { ...binding.source, parts };
    binding.remember?.(mark, range);
    selection.removeAllRanges();
    skipClick = true;
    ui.add(mark).catch((error) => ui.error(error));
  }
  document.addEventListener(
    'pointerdown',
    (event) => {
      skipClick = false;
      pressed = containerAt(event.target);
      down = eligible(pressed) && event.button === 0;
      window.clearTimeout(timer);
    },
    true,
  );
  document.addEventListener('selectionchange', () => {
    if (down) return;
    window.clearTimeout(timer);
    // WebKit may deliver selection changes after a long press without a pointerup.
    timer = window.setTimeout(save, 420);
  });
  function finish(event) {
    if (!down) return;
    down = false;
    window.clearTimeout(timer);
    if (event.pointerType === 'touch' || event.type === 'pointercancel') timer = window.setTimeout(save, 420);
    else save();
  }
  window.addEventListener('pointerup', finish, true);
  window.addEventListener('pointercancel', finish, true);
  window.addEventListener('blur', () => {
    down = false;
    window.clearTimeout(timer);
  });
  document.addEventListener(
    'click',
    (event) => {
      const node = containerAt(event.target);
      if (!eligible(node) || event.target.closest('button,a') || !window.getSelection()?.isCollapsed) return;
      if (skipClick && node === pressed) {
        event.stopPropagation();
        return;
      }
      const ids = new Set();
      let target;
      for (const item of ranges) {
        if (node !== item.node) continue;
        const rect = [...(item.range.getClientRects?.() || [])].find(
          (box) =>
            event.clientX >= box.left &&
            event.clientX <= box.right &&
            event.clientY >= box.top &&
            event.clientY <= box.bottom,
        );
        if (rect) {
          target = rect;
          ids.add(item.id);
        }
      }
      if (ids.size) {
        event.stopPropagation();
        ui.show([...ids], target);
      }
    },
    true,
  );
  schedule();
  function lookup(mark) {
    return [...document.querySelectorAll('[data-highlight-source]')].find(
      (node) => eligible(node) && sameSource(bindings.get(node), mark),
    );
  }
  return {
    schedule,
    actions(mark) {
      const node = lookup(mark);
      return node ? bindings.get(node).actions?.(mark) : undefined;
    },
    locate(mark) {
      const node = lookup(mark);
      // 摘录只呈现原书的一部分。要求返回时须定位原书，不停留在副本。
      if (!node || bindings.get(node).toDisplay) return false;
      const range = rangeOf(node, mark.parts[0]);
      if (!range) return false;
      for (let parent = node; parent; parent = parent.parentElement) {
        if (parent.tagName === 'DETAILS') parent.open = true;
      }
      const reveal = bindings.get(node).reveal;
      if (reveal) reveal(range);
      else range.startContainer.parentElement?.scrollIntoView?.({ block: 'center' });
      return true;
    },
  };
}
