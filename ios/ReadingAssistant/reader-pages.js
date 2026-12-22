// Runs only in WKContentWorld.defaultClient. The document's own scripts stay disabled.
globalThis.ReadingPages = (() => {
  const article = document.getElementById('saved-article');
  const flow = document.getElementById('flow');
  const paper = document.getElementById('spread');
  const folios = document.getElementById('folios');
  const post = (action, detail = {}) =>
    window.webkit.messageHandlers.readingPage.postMessage({ action, ...detail });
  let font, columns, motion, step, anchor, text, runs;
  let starts = [],
    marks = [],
    page = 0,
    resize,
    selection,
    continuation,
    touch,
    drag,
    edgeTimer,
    saveTimer;
  let pressed = false;
  const painted = new Set();
  const clamp = (value, max) => Math.max(0, Math.min(value, max));
  const spread = (target) => Math.floor(clamp(target, starts.length - 1) / columns) * columns;

  function initialize(input) {
    if (input.epub) {
      article.className = 'epub';
      const source = input.sections.join('');
      let start = 0;
      for (const part of input.epub.blocks) {
        if (part.image !== undefined) {
          const image = document.createElement('img');
          image.addEventListener('load', queueLayout, { once: true });
          image.src = input.epub.images[part.image];
          image.alt = part.alt;
          article.append(image);
        } else {
          const value = source.slice(start, part.end);
          if (!ReadingArticle.appendCode(article, value, part.code)) {
            const node = document.createElement(part.heading ? 'h2' : 'p');
            node.textContent = value;
            article.append(node);
          }
          start = part.end;
        }
      }
    } else if (input.sections) {
      article.className = 'plain';
      for (const part of input.sections) article.append(document.createTextNode(part));
    } else {
      const title = flow.querySelector('header h1');
      const heading = article.querySelector('h1,h2');
      if (heading && title && heading.textContent.trim() === title.textContent) heading.remove();
    }
    text = article.textContent;
    runs = [];
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    let offset = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.length) runs.push({ node, offset, table: node.parentElement.closest('table') });
      offset += node.length;
    }
    anchor = clamp(input.offset, text.length);
  }

  function lowerBound(lo, hi, found) {
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (found(mid)) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  function rangeAt(start, end) {
    if (!runs.length || start < 0 || end <= start || end > text.length) return null;
    const runAt = (at) =>
      runs[lowerBound(0, runs.length - 1, (i) => runs[i].offset + runs[i].node.length > at)];
    const first = runAt(start),
      last = runAt(end - 1);
    const range = document.createRange();
    range.setStart(first.node, start - first.offset);
    range.setEnd(last.node, end - last.offset);
    return range;
  }

  function locate(ref) {
    if (Number.isSafeInteger(ref.start) && ref.text && text.startsWith(ref.text, ref.start)) {
      return rangeAt(ref.start, ref.start + ref.text.length);
    }
    return ReadingArticle.locate(article, ref);
  }

  function columnAt(offset) {
    if (offset <= 0) return 0;
    const next = lowerBound(0, starts.length, (i) => starts[i] > offset);
    return Math.max(0, next - 1);
  }

  function indexPages() {
    // The column index counts visible glyphs; the offsets still include every original
    // text node and all whitespace. An image-only page can have the next page's offset.
    const left = flow.getBoundingClientRect().left;
    const column = (box) => Math.max(0, Math.floor((box.left + box.width * 0.5 - left) / step));
    const range = document.createRange();
    starts = [0];
    for (const { node, offset, table } of runs) {
      const probe = (i) => {
        if (table) return column(table.getBoundingClientRect());
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        // At a line break WebKit can return the previous line's empty caret first.
        const boxes = range.getClientRects();
        const box = boxes[0]?.width ? boxes[0] : (boxes[1] ?? boxes[0]);
        return box ? column(box) : -1;
      };
      const first = node.data.length - node.data.trimStart().length;
      const last = node.data.trimEnd().length - 1;
      if (last < first) continue;
      const endPage = probe(last);
      let cursor = first;
      while (starts.length <= endPage) {
        cursor = lowerBound(cursor, last, (i) => probe(i) >= starts.length);
        starts.push(offset + cursor);
      }
    }
    const images = new Map();
    for (const img of article.querySelectorAll('img')) {
      const box = img.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      const at = column(img.closest('table')?.getBoundingClientRect() ?? box);
      images.set(at, img.alt || '插图');
      while (starts.length <= at) starts.push(text.length);
    }
    return starts.map((start, i) => {
      const stop = Math.min(starts[i + 1] ?? text.length, start + 180);
      const end = /[\uDC00-\uDFFF]/.test(text.charAt(stop)) ? stop - 1 : stop;
      const preview = text.slice(start, end).trim();
      return images.has(i) ? '▧ ' + images.get(i).slice(0, 30) + '\n' + preview : preview;
    });
  }

  function display(target) {
    page = spread(target);
    flow.style.transform = 'translateX(' + -step * page + 'px)';
    folios.replaceChildren();
    if (paper.clientWidth < 640) return;
    for (let i = 0; i < columns; i++) {
      const label = document.createElement('span');
      if (page + i < starts.length) label.textContent = String(page + i + 1);
      folios.append(label);
    }
  }

  function layout() {
    if (!font || !paper.clientWidth || !paper.clientHeight) return;
    paper.getAnimations().forEach((a) => a.cancel());
    flow.getAnimations().forEach((a) => a.cancel());
    step = Math.floor(paper.clientWidth / columns);
    const pad = Math.round(Math.max(12, Math.min(70, step * (step < 500 ? 0.065 : 0.09))));
    const top = paper.clientWidth < 640 ? 20 : 32;
    const height = Math.max(70, paper.clientHeight - top - (paper.clientWidth < 640 ? 16 : 42));
    Object.assign(flow.style, {
      transform: 'none',
      fontSize: font + 'px',
      top: top + 'px',
      left: pad + 'px',
      width: Math.max(1, step - 2 * pad) + 'px',
      height: height + 'px',
      columnGap: 2 * pad + 'px',
    });
    // WebKit otherwise lays a single column out as a continuous vertical strip.
    flow.style.columnWidth = flow.style.width;
    flow.style.setProperty('--image-height', Math.max(32, height - 2 * font) + 'px');
    const labels = indexPages();
    anchor = continuation?.from ?? selection?.start ?? anchor;
    display(columnAt(anchor));
    post('layout', { starts, labels, page, anchor });
    if (selection && !continuation) reportSelection(selection);
  }

  function queueLayout() {
    cancelAnimationFrame(resize);
    resize = requestAnimationFrame(layout);
  }

  function highlight(name, ranges) {
    if (globalThis.Highlight && globalThis.CSS?.highlights) {
      if (ranges.length) CSS.highlights.set(name, new Highlight(...ranges));
      else CSS.highlights.delete(name);
    }
  }

  function clearSelection() {
    clearTimeout(saveTimer);
    clearTimeout(edgeTimer);
    drag = null;
    const origin = continuation?.start;
    continuation = null;
    selection = null;
    getSelection().removeAllRanges();
    highlight('continuation', []);
    post('select');
    if (origin !== undefined) {
      anchor = origin;
      display(columnAt(origin));
      post('turn', { page, anchor });
    }
  }

  function turn(target, offset) {
    if (continuation) return;
    const next = spread(target),
      previous = page;
    anchor = offset ?? (next === previous ? anchor : starts[next]);
    if (selection) clearSelection();
    highlight('reading-source', []);
    display(next);
    post('turn', { page, anchor });
    if (next === previous || motion === 'none' || offset !== undefined) return;
    const direction = next > previous ? 1 : -1;
    const curl = motion === 'curl';
    const start = curl
      ? 'perspective(1300px) rotateY(' + direction * 80 + 'deg)'
      : 'translateX(' + direction * 100 + '%)';
    paper.getAnimations().forEach((a) => a.cancel());
    paper.animate(
      [
        { transform: start, boxShadow: '6px 0 12px #28231633' },
        { transform: 'none', boxShadow: 'none' },
      ],
      { duration: curl ? 380 : 290, easing: 'cubic-bezier(.2,.68,.2,1)' },
    );
  }

  function reportSelection(hit) {
    selection = hit;
    if (!hit) return post('select');
    const next = starts[page + columns];
    const canExtend =
      !continuation &&
      next !== undefined &&
      hit.start >= starts[page + columns - 1] &&
      hit.end <= next &&
      !text.slice(hit.end, next).trim() &&
      text.slice(next, starts[page + columns + 1]).trim().length > 0;
    post('select', { ...hit, canExtend });
    if (!pressed && !drag) scheduleSave();
  }

  // Selection events arrive for every handle movement. Wait for release
  // and for WebKit's final selectionchange before committing one excerpt.
  function commitSelection() {
    if (!selection || pressed || drag || !selection.text.trim()) return;
    const saved = selection;
    const next = starts[page + columns];
    const canExtend =
      next !== undefined &&
      saved.end <= next &&
      !text.slice(saved.end, next).trim() &&
      !!text.slice(next, starts[page + columns + 1]).trim();
    continuation = null;
    clearSelection();
    post('save', { ...saved, canExtend });
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(commitSelection, 320);
  }

  function extend() {
    if (!selection || continuation || page + columns >= starts.length) return;
    const from = starts[page + columns];
    if (selection.end > from || text.slice(selection.end, from).trim()) return;
    const start = selection.start;
    turn(page + columns);
    continuation = { start, from };
    highlight('continuation', [rangeAt(start, from)]);
  }

  function finishAt(end) {
    const { start, from } = continuation;
    const limit = starts[columnAt(from) + 1] ?? text.length;
    if (end <= from || end > limit || !text.slice(from, end).trim()) return;
    const joint = rangeAt(start, end);
    if (!joint) return;
    highlight('continuation', [joint]);
    reportSelection(ReadingArticle.selection(article, joint));
  }

  document.addEventListener('selectionchange', () => {
    if (!runs || drag?.crossed) return;
    const current = getSelection();
    const hit = current.rangeCount ? ReadingArticle.selection(article, current.getRangeAt(0)) : null;
    if (continuation) {
      if (hit) finishAt(hit.end);
    } else if (hit || selection) reportSelection(hit);
  });

  function endpoint(x, y, accept = finishAt) {
    const caret = document.caretPositionFromPoint?.(x, y);
    const range = caret ? null : document.caretRangeFromPoint?.(x, y);
    const node = caret?.offsetNode ?? range?.startContainer;
    const local = caret?.offset ?? range?.startOffset;
    const run = runs.find((row) => row.node === node);
    if (!run) return;
    for (const index of [local - 1, local]) {
      if (index < 0 || index >= node.length) continue;
      const hit = run.offset + index;
      const box = Array.from(rangeAt(hit, hit + 1)?.getClientRects() ?? []).find((r) => r.width > 0);
      if (box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
        accept(hit + (/^[\uD800-\uDBFF]$/.test(text[hit]) ? 2 : 1));
        return;
      }
    }
  }

  // Keep long press and selection handles with WebKit, including a drag across two columns.
  function pointerDown(e) {
    if (e.isPrimary && !e.target.closest('table')) {
      pressed = true;
      clearTimeout(saveTimer);
    }
    touch =
      e.isPrimary && !selection && !continuation && !e.target.closest('table')
        ? { x: e.clientX, y: e.clientY, time: e.timeStamp }
        : null;
  }
  let swipeTime = -Infinity;
  paper.addEventListener('pointerdown', pointerDown);
  function paintDrag(end) {
    if (!drag || end <= drag.start) return;
    const range = rangeAt(drag.start, end);
    if (!range) return;
    highlight('continuation', [range]);
    reportSelection(ReadingArticle.selection(article, range));
  }

  function moveDrag(x, y) {
    if (!pressed || !selection || continuation) return;
    const edge = Math.max(23, clamp(Math.round(paper.clientWidth * 0.06), 34));
    const direction = x >= paper.clientWidth - edge ? 1 : x <= edge ? -1 : 0;
    if (!direction) {
      clearTimeout(edgeTimer);
      if (drag) {
        drag.direction = 0;
        drag.locked = false;
        if (drag.crossed) endpoint(x, y, paintDrag);
      }
      return;
    }
    drag ??= { start: selection.start, crossed: false };
    if (drag.locked || drag.direction === direction) return;
    drag.direction = direction;
    clearTimeout(edgeTimer);
    edgeTimer = setTimeout(() => {
      if (!drag || !pressed || !selection) return;
      const next = page + direction * columns;
      if (next < spread(columnAt(drag.start)) || next >= starts.length) return;
      const through = direction > 0 ? next + 1 : page;
      const from = direction > 0 ? columnAt(drag.start) : next;
      for (let i = from; i < through; i++) {
        if (!text.slice(starts[i], starts[i + 1]).trim()) return;
      }
      drag.crossed = true;
      drag.locked = true; // Leave the edge before requesting another turn.
      getSelection().removeAllRanges();
      anchor = starts[next];
      display(next);
      post('turn', { page, anchor });
      const end = direction > 0 ? anchor : (starts[next + columns] ?? text.length);
      paintDrag(end);
      if (motion !== 'none' && paper.animate) {
        paper.animate([{ transform: 'translateX(' + 100 * direction + '%)' }, { transform: 'none' }],
          { duration: 260, easing: 'ease-out' });
      }
    }, 420);
  }

  function finishDrag() {
    clearTimeout(edgeTimer);
    const crossed = drag?.crossed;
    pressed = false;
    drag = null;
    if (crossed) {
      // Native selection is already collapsed after a cross-page drag. Commit
      // before WebKit's delayed empty selectionchange can clear the excerpt.
      swipeTime = performance.now();
      commitSelection();
    } else scheduleSave();
  }

  paper.addEventListener('pointermove', (e) => {
    if (e.isPrimary) moveDrag(e.clientX, e.clientY);
  });
  paper.addEventListener('pointercancel', () => {
    touch = null;
    finishDrag();
  });
  // On iOS a native long press may take ownership of the pointer stream.
  paper.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 1 || !selection || e.target.closest('table')) return;
    pressed = true;
    moveDrag(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: true });
  paper.addEventListener('touchend', finishDrag);
  paper.addEventListener('touchcancel', finishDrag);
  paper.addEventListener('pointerup', (e) => {
    finishDrag();
    const origin = touch;
    touch = null;
    if (
      !origin ||
      !starts.length ||
      selection ||
      !getSelection().isCollapsed ||
      e.timeStamp - origin.time > 800
    )
      return;
    const dx = e.clientX - origin.x;
    if (
      Math.abs(dx) > Math.min(100, paper.clientWidth * 0.19) &&
      Math.abs(dx) > Math.abs(e.clientY - origin.y) * 1.3
    ) {
      swipeTime = e.timeStamp;
      turn(page - Math.sign(dx) * columns);
    }
  });
  paper.addEventListener('click', (e) => {
    e.preventDefault();
    if (!starts.length || e.timeStamp - swipeTime < 320) return;
    const { clientX: x, clientY: y } = e;
    if (continuation) return endpoint(x, y);
    if (selection || !getSelection().isCollapsed) return;
    for (const [index, range] of marks.entries()) {
      if (
        range &&
        Array.from(range.getClientRects()).some(
          (box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom,
        )
      ) {
        return post('open', { index });
      }
    }
    const fraction = x / paper.clientWidth;
    if (fraction < 0.22 || fraction > 0.78) turn(page + (fraction > 0.5 ? columns : -columns));
  });
  window.addEventListener('resize', queueLayout);
  document.fonts?.addEventListener('loadingdone', queueLayout);

  function update(input) {
    if (!runs) initialize(input);
    if (input.motion) {
      motion = input.motion;
      paper.dataset.motion = motion;
    }
    if (input.font || input.columns) {
      font = input.font;
      columns = input.columns;
      paper.dataset.columns = String(columns);
      layout();
    }
    if (input.marks) {
      for (const name of painted) highlight(name, []);
      painted.clear();
      marks = input.marks.map(locate);
      const groups = new Map();
      const plain = [];
      marks.forEach((range, index) => {
        if (!range) return;
        const hex = input.marks[index].color;
        if (!/^#[a-fA-F0-9]{6}$/.test(hex)) return plain.push(range);
        if (!groups.has(hex)) groups.set(hex, []);
        groups.get(hex).push(range);
      });
      highlight('discussion-marks', plain);
      let style = document.getElementById('reader-personal-ink');
      if (!style) {
        style = document.createElement('style');
        style.id = 'reader-personal-ink';
        document.head.append(style);
      }
      style.textContent = '';
      for (const [hex, ranges] of groups) {
        const name = 'personal-' + hex.slice(1);
        style.textContent += '::highlight(' + name + '){background-color:' + hex + '66;color:#24251e}';
        highlight(name, ranges);
        painted.add(name);
      }
    }
    if (input.cancel) clearSelection();
    if (input.resume) {
      const range = locate(input.resume);
      if (!range) return post('missing');
      selection = ReadingArticle.selection(article, range);
    }
    if (input.extend) extend();
    if (Number.isInteger(input.page) && starts.length) turn(input.page);
    if (input.jump === null) highlight('reading-source', []);
    else if (input.jump) {
      const range = locate(input.jump);
      const hit = range && ReadingArticle.selection(article, range);
      if (!hit) return post('missing');
      turn(columnAt(hit.start), hit.start);
      highlight('reading-source', [range]);
    }
  }

  return { update };
})();
