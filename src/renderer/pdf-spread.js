import { element } from './reflection-fields.js';
import { preferences, spreadControls } from './spread-controls.js';
import { bindSpreadInput } from './spread-input.js';
import { animateTurn, slideLayers } from './spread-motion.js';
import { spreadStart } from './spread-position.js';
import { createPdfContinuation } from './reading-continuation.js';
import { bindReadingEdge } from './reading-edge.js';

// 书架、讨论和页码框始终用从 1 开始的物理页。只有滑块以幅为单位。
export function pdfLayout(width, count, target, double) {
  const wide = width >= 820 && count > 1;
  const columns = wide && double ? 2 : 1;
  const page = Math.min(count, Math.max(1, target));
  const start = spreadStart(page - 1, count, columns);
  const numbers = Array.from({ length: Math.min(count - start, columns) }, (_, i) => start + i + 1);
  return { wide, columns, page, start, numbers, pages: count };
}

// 两幅都用原始 PDF.js 画布。临时幅不进入标注索引，也不克隆高分辨率像素。
function transition({ paper, pane, surfaces, direction, effect, done }) {
  const incoming = element('div', 'pdf-incoming');
  incoming.inert = true;
  incoming.setAttribute('aria-hidden', 'true');
  const group = element('div', 'pdf-group');
  group.append(...surfaces);
  incoming.append(group);
  paper.append(incoming);
  paper.classList.add('spread-moving');
  if (effect === 'slide') {
    const forward = direction === 1;
    const [front, back] = forward ? [pane, incoming] : [incoming, pane];
    front.classList.add('slide-sheet');
    back.classList.add('slide-below');
    const paint = slideLayers(paper, forward);
    return animateTurn(effect, paint ?? (() => {}), (commit) => {
      front.classList.remove('slide-sheet');
      back.classList.remove('slide-below');
      paper.classList.remove('spread-moving');
      incoming.remove();
      done(commit);
    });
  }
  const outgoing = [...pane.querySelectorAll('.pdf-page')];
  const pair =
    outgoing.length === 2 &&
    surfaces.length === 2 &&
    pane.scrollWidth <= pane.clientWidth &&
    incoming.scrollWidth <= incoming.clientWidth;
  function paint(t) {
    const front = t < 0.5;
    const angle = (front ? -180 * t : 180 * (1 - t)) * direction;
    const top = front ? pane : incoming,
      bottom = front ? incoming : pane;
    top.style.zIndex = '2';
    bottom.style.zIndex = '1';
    const right = front === (direction === 1);
    const leaf = pair ? (front ? outgoing : surfaces)[Number(right)] : top;
    for (const node of pair ? [...outgoing, ...surfaces] : [pane, incoming]) {
      node.style.transform = '';
      node.style.visibility = '';
    }
    if (pair) {
      bottom.style.clipPath = right ? 'inset(0 0 0 50%)' : 'inset(0 50% 0 0)';
      top.style.clipPath = '';
    } else bottom.style.visibility = 'hidden';
    leaf.style.transformOrigin = right ? 'left center' : 'right center';
    leaf.style.transform = 'perspective(1800px) rotateY(' + angle + 'deg)';
  }
  return animateTurn(effect, paint, (commit) => {
    paper.classList.remove('spread-moving');
    for (const node of [pane, ...surfaces, ...outgoing]) {
      for (const key of ['transform', 'transformOrigin', 'zIndex', 'clipPath', 'visibility'])
        node.style[key] = '';
    }
    incoming.remove();
    done(commit);
  });
}

export function mountPdfSpread({
  renderer,
  pane,
  body,
  marks,
  current,
  savePosition,
  saveHighlight,
  saveParts,
  feedback,
}) {
  const controller = new AbortController();
  const { signal } = controller;
  const count = renderer.pageCount;
  const $ = (selector) => document.querySelector(selector);
  const toolbar = $('.reader-tools');
  const previous = $('#previous-page'),
    next = $('#next-page'),
    number = $('#page-number');
  const zoom = $('#pdf-zoom'),
    minus = $('#pdf-zoom-out'),
    plus = $('#pdf-zoom-in');
  const steps = [...zoom.options].map((option) => Number(option.value)).filter(Number.isFinite);
  const status = $('#reader-status');
  const shell = element('div', 'pdf-host');
  const stage = element('div', 'pdf-stage');
  const paper = element('div', 'pdf-window');
  const original = [previous, next, status].map((node) => ({
    node,
    placeholder: document.createComment(node.id),
  }));
  for (const { node, placeholder } of original) node.replaceWith(placeholder);
  pane.before(shell);
  shell.append(stage);
  stage.append(previous, paper, next);
  paper.append(pane);
  previous.classList.add('spread-edge', 'spread-prev');
  next.classList.add('spread-edge', 'spread-next');
  number.max = String(count);
  $('#page-total').textContent = '/ ' + count;
  const controls = spreadControls({
    host: shell,
    toolbar,
    body,
    signal,
    layout: redraw,
    allowFold: true,
    fixed: true,
  });
  controls.footer.prepend(status);
  controls.seek.disabled = true;
  $('#pdf-controls').inert = true;
  toolbar.querySelector('.spread-layout').disabled = true;
  let shown;
  let pending;
  let preview;
  let resizeTimer;
  const continuation = createPdfContinuation({
    pane,
    paper,
    footer: controls.footer,
    signal,
    marks,
    feedback,
    canTurn: (page) => !pending && shown?.numbers.at(-1) === page && page < count,
    turn: (page) => render(page, 0, 0, null, { direction: 1, progress: 0, commit: true }),
    cancelTurn: cancel,
    save: (anchor) => saveHighlight(current.id, anchor),
  });

  const plan = (target) => pdfLayout(shell.clientWidth, count, target, preferences.double);
  if (saveParts)
    bindReadingEdge({
      body,
      paper,
      marks,
      signal,
      feedback,
      canTurn: (direction) =>
        shown &&
        !pending &&
        !continuation.active &&
        pane.scrollWidth <= pane.clientWidth + 1 &&
        (direction > 0 ? shown.start + shown.columns < count : shown.start > 0),
      turn: (direction) =>
        render(shown.start + 1 + direction * shown.columns, 0, 0, null, {
          direction,
          progress: 0,
          commit: true,
          extending: true,
        }),
      save: saveParts,
    });
  function update(info) {
    const { columns, start, page, percent, rendered, numbers } = info;
    controls.update({ ...info, chapter: -1 });
    shell.dataset.columns = columns;
    shell.dataset.start = start;
    previous.disabled = start === 0;
    next.disabled = start + columns >= count;
    previous.title = columns === 2 ? '上一组页面' : '上一页';
    next.title = columns === 2 ? '下一组页面' : '下一页';
    previous.setAttribute('aria-label', previous.title);
    next.setAttribute('aria-label', next.title);
    number.value = page;
    minus.disabled = percent <= steps[0];
    plus.disabled = percent >= steps.at(-1);
    const recognition = rendered[numbers.indexOf(page)].recognition;
    status.textContent = [Math.round(percent) + '%', recognition].filter(Boolean).join(' · ');
    status.title = status.textContent;
  }

  // 已提交的页保持可读，直到最新请求就绪。取消或失败时丢弃临时幅。
  function cancel() {
    clearTimeout(resizeTimer);
    const prior = pending;
    pending = undefined;
    prior?.motion?.stop();
    renderer.cancel();
    shell.removeAttribute('aria-busy');
  }
  function activeSurface(page) {
    return body.querySelector('.pdf-page[data-page="' + page + '"]');
  }
  function focusPage(page) {
    if (!shown || pending || !shown.numbers.includes(page) || page === shown.page) return;
    current.page = shown.page = page;
    update(shown);
    void savePosition();
  }
  function restore(request) {
    const { left, scroll, page, center } = request;
    pane.scrollTo(left, scroll);
    const rect = activeSurface(page).getBoundingClientRect();
    const box = pane.getBoundingClientRect();
    if (center) {
      pane.scrollBy(
        rect.left + center.x * rect.width - box.left - pane.clientWidth / 2,
        rect.top + center.y * rect.height - box.top - pane.clientHeight / 2,
      );
    } else if (
      rect.left >= box.right ||
      rect.right <= box.left ||
      (left === 0 && page !== request.numbers[0] && rect.right > box.right + 1)
    ) {
      pane.scrollBy(rect.left - box.left - 8, 0);
    }
  }
  function show(...args) {
    continuation.clear();
    return render(...args);
  }
  async function render(target, scroll = 0, left = 0, center, gesture) {
    if (signal.aborted || !Number.isInteger(target)) return false;
    cancel();
    const layout = plan(target);
    const request = { ...layout, scroll, left, center, zoom: zoom.value, gesture };
    const width = pane.clientWidth;
    const height = pane.clientHeight;
    pending = request;
    shell.setAttribute('aria-busy', 'true');
    const { numbers, page } = request;
    if (!shown) status.textContent = '正在打开第 ' + page + ' 页…';
    const style = getComputedStyle(shell);
    const padding = parseFloat(style.getPropertyValue('--pdf-padding'));
    const gap = parseFloat(style.getPropertyValue('--pdf-gap'));
    const available = {
      width: Math.max(1, width - 2 * padding - gap * (numbers.length - 1)),
      height: Math.max(1, height - 2 * padding),
    };
    try {
      const result = await renderer.prepare(numbers, request.zoom, available);
      if (!result || pending !== request) return false;
      const surfaces = result.rendered.map((item) => item.surface);
      if (gesture && (controls.effect !== 'none' || gesture.commit === undefined)) {
        const commit = await new Promise((resolve) => {
          request.motion =
            controls.effect === 'none'
              ? { move() {}, finish: resolve, stop: () => resolve(false) }
              : transition({
                  paper,
                  pane,
                  surfaces,
                  direction: gesture.direction,
                  effect: controls.effect,
                  done: resolve,
                });
          request.motion.move(gesture.progress);
          if (gesture.commit !== undefined) request.motion.finish(gesture.commit);
        });
        if (pending !== request || !commit) return false;
      }
      if (pending !== request) return false;
      // 首次解码期间窗口可能已经缩窄，避免把旧画布与新页码拼成一幅。
      if (width !== pane.clientWidth || height !== pane.clientHeight || layout.columns !== plan(page).columns)
        return render(page, scroll, left, center);
      $('#citation-excerpt').hidden = true;
      body.replaceChildren(...surfaces);
      current.page = page;
      shown = { ...layout, ...result, zoom: request.zoom };
      $('#pdf-controls').inert = false;
      update(shown);
      restore(request);
      marks.setContext(current.id, page);
      if (preview) marks.preview(preview);
      pending = undefined;
      shell.removeAttribute('aria-busy');
      // 新幅的字层已可见。续选端点必须立即跟随鼠标，不等待阅读进度写盘。
      if (gesture?.extending) void savePosition();
      else await savePosition();
      return !signal.aborted && current.page === page;
    } catch (error) {
      if (pending !== request) return false;
      if (!shown) throw error;
      zoom.value = shown.zoom;
      update(shown);
      status.textContent = '此页加载失败，请重试';
      return false;
    } finally {
      if (pending === request) {
        pending = undefined;
        shell.removeAttribute('aria-busy');
      }
    }
  }

  function redraw() {
    if (signal.aborted || !shown) return;
    const page = pending?.page ?? shown.page;
    const rect = activeSurface(page)?.getBoundingClientRect();
    const box = pane.getBoundingClientRect();
    const center = rect?.width && {
      x: Math.max(0, Math.min(1, (box.left + pane.clientWidth / 2 - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (box.top + pane.clientHeight / 2 - rect.top) / rect.height)),
    };
    void show(page, pane.scrollTop, pane.scrollLeft, center);
  }

  function begin(direction, commit) {
    if (!shown || pending) return false;
    const page = shown.start + 1 + direction * shown.columns;
    if (page < 1 || page > count) return false;
    void show(page, 0, 0, null, { direction, progress: 0, commit });
    return true;
  }
  const cancelDrag = bindSpreadInput({
    host: shell,
    paper,
    previous,
    next,
    signal,
    enabled: () => !pane.inert && !controls.open && !$('.model-panel[open]') && Boolean(shown),
    start: (direction) => begin(direction),
    move(progress) {
      if (!pending?.gesture) return;
      pending.gesture.progress = progress;
      pending.motion?.move(progress);
    },
    finish(commit) {
      if (!pending?.gesture) return;
      pending.gesture.commit = commit;
      if (!pending.motion && !commit) cancel();
      else pending.motion?.finish(commit);
    },
    turn: (direction) => begin(direction, true),
    jump: (where) => void show(where === 'first' ? 1 : count),
  });
  pane.addEventListener(
    'pointerdown',
    (event) => {
      const surface = event.target.closest('.pdf-page');
      if (surface) focusPage(Number(surface.dataset.page));
    },
    { signal },
  );
  number.addEventListener(
    'change',
    () => {
      if (!number.value || !Number.isInteger(number.valueAsNumber)) number.value = current.page;
      else void show(number.valueAsNumber);
    },
    { signal },
  );
  controls.seek.oninput = () => void show(Number(controls.seek.value) * shown.columns + 1);
  zoom.addEventListener('change', redraw, { signal });
  function step(increase) {
    const percent = Number(zoom.value) || shown?.percent;
    const value = increase ? steps.find((n) => n > percent) : steps.findLast((n) => n < percent);
    if (!value) return;
    zoom.value = String(value);
    redraw();
  }
  minus.addEventListener('click', () => step(false), { signal });
  plus.addEventListener('click', () => step(true), { signal });
  const resize = new ResizeObserver(() => {
    if (!shown) return;
    cancelDrag();
    if (pending?.gesture && !pending.gesture.commit) cancel();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(redraw, 80);
  });
  resize.observe(pane);
  return {
    show,
    continuation,
    cancel() {
      continuation.clear();
      cancel();
    },
    focusPage,
    preview(anchor) {
      preview = anchor;
      // 从右页划线进入讨论后，侧栏可能把双页压成单页，此时仍对照所点的那一页。
      if (!Array.isArray(anchor?.pdfRanges) || !anchor.pdfRanges.some((part) => part?.page === current.page))
        focusPage(anchor?.page);
      marks.preview(anchor);
    },
    async close() {
      resize.disconnect();
      controller.abort();
      cancel();
      $('#pdf-controls').inert = false;
      previous.classList.remove('spread-edge', 'spread-prev');
      next.classList.remove('spread-edge', 'spread-next');
      for (const { node, placeholder } of original) placeholder.replaceWith(node);
      status.removeAttribute('title');
      shell.replaceWith(pane);
      await renderer.close();
    },
  };
}
