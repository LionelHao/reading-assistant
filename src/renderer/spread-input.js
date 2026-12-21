// 输入只给出翻页意图。页数、边界、当前动画及其取消由两种预览共用的分页器处理。
export function bindSpreadInput({
  host,
  paper,
  previous,
  next,
  enabled,
  start,
  move,
  finish,
  turn,
  jump,
  signal,
}) {
  const doc = host.ownerDocument;
  const win = doc.defaultView;
  const listen = (element, type, handler, options) =>
    element.addEventListener(type, handler, { signal, ...options });
  const controls = 'input,select,textarea,summary,[contenteditable],[role="slider"],[role="menu"],[popover]';
  let drag;
  let sweep;
  let skipClick = false;
  let blurred = false;

  function allowed(event) {
    return (
      !blurred &&
      !event?.defaultPrevented &&
      !event?.metaKey &&
      !event?.ctrlKey &&
      !event?.altKey &&
      !event?.shiftKey &&
      enabled() &&
      !host.closest('[inert],[hidden]') &&
      !doc.querySelector('dialog[open]') &&
      win.getSelection()?.isCollapsed !== false
    );
  }

  // 保留代码块、宽表格等容器自己的横向滚动。
  function nestedScroll(target) {
    for (let node = target; node && node !== paper && node !== host; node = node.parentElement) {
      if (node.scrollWidth > node.clientWidth && /^(auto|scroll)$/.test(win.getComputedStyle(node).overflowX))
        return true;
    }
    return false;
  }

  listen(doc, 'keydown', (event) => {
    const { target, key } = event;
    if (!['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'].includes(key)) return;
    if (drag || sweep || event.isComposing || event.keyCode === 229 || !allowed(event)) return;
    if (target !== doc && target !== doc.body && target !== doc.documentElement) {
      if (!host.contains(target) && !target.closest('.reader-toolbar,.writing-toolbar')) return;
      if (target.closest(controls) || nestedScroll(target)) return;
    }
    event.preventDefault();
    if (key === 'Home' || key === 'End') jump(key === 'Home' ? 'first' : 'last');
    else turn(key === 'ArrowLeft' || key === 'PageUp' ? -1 : 1);
  });

  function buttonDirection(target) {
    if (previous.contains(target)) return -1;
    if (next.contains(target)) return 1;
    return 0;
  }
  function marginDirection(event) {
    const bounds = paper.getBoundingClientRect();
    const pad = parseFloat(win.getComputedStyle(paper).getPropertyValue('--spread-pad')) - 4;
    if (event.clientX < bounds.left + pad) return -1;
    if (event.clientX > bounds.right - pad) return 1;
    return 0;
  }
  function onPage(target) {
    return paper.contains(target) && !target.closest(controls + ',a,button,mark') && !nestedScroll(target);
  }

  function stopSweep(commit) {
    if (!sweep) return;
    win.clearTimeout(sweep.timer);
    sweep = undefined;
    locked = true;
    if (commit !== undefined) finish(commit);
  }

  function cancelDrag() {
    stopSweep();
    const pointer = drag;
    drag = undefined;
    if (!pointer) return;
    skipClick = true;
    if (host.hasPointerCapture?.(pointer.id)) host.releasePointerCapture(pointer.id);
  }
  function interrupt() {
    const active = drag?.direction || sweep;
    cancelDrag();
    if (active) finish(false);
  }
  signal.addEventListener('abort', cancelDrag, { once: true });
  listen(win, 'blur', () => {
    blurred = true;
    interrupt();
  });
  listen(win, 'focus', () => {
    blurred = false;
  });
  listen(host, 'pointerdown', (event) => {
    if (drag || sweep) interrupt();
    skipClick = false;
    if (!event.isPrimary || event.button !== 0 || !allowed(event)) return;
    if (!buttonDirection(event.target)) {
      if (!onPage(event.target)) return;
      // 鼠标或笔从正文起拖交给浏览器原生选区。触摸允许从纸面横扫。
      if (event.pointerType !== 'touch' && !marginDirection(event)) return;
      if (event.pointerType !== 'touch') event.preventDefault();
    }
    drag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
      width: paper.getBoundingClientRect().width,
      direction: 0,
    };
  });
  listen(win, 'pointermove', (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    if (!allowed(event)) return interrupt();
    const dx = drag.x - event.clientX;
    if (!drag.direction) {
      const dy = drag.y - event.clientY;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 7) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.15 || !start(Math.sign(dx))) return cancelDrag();
      drag.direction = Math.sign(dx);
      if (event.isTrusted) host.setPointerCapture(event.pointerId);
    }
    move(Math.max(0, Math.min(1, (dx * drag.direction) / drag.width)));
  });
  listen(win, 'pointerup', (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    const { x, direction, width, time } = drag;
    drag = undefined;
    if (!direction) return;
    skipClick = true;
    const distance = (x - event.clientX) * direction;
    const quick = distance > 46 && distance / Math.max(1, event.timeStamp - time) > 0.42;
    finish(allowed(event) && (quick || distance > Math.min(width * 0.18, 146)));
  });
  listen(win, 'pointercancel', (event) => {
    if (drag?.id === event.pointerId) interrupt();
  });
  listen(host, 'lostpointercapture', (event) => {
    if (event.target === host && drag?.id === event.pointerId) interrupt();
  });
  // 拖动松手也会产生 click，须在原文标注的捕获监听器前拦下，键盘点击仍有效。
  listen(
    doc,
    'click',
    (event) => {
      if (!host.contains(event.target)) return;
      if (skipClick && event.detail) {
        skipClick = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!allowed(event)) return;
      const direction =
        buttonDirection(event.target) || (event.detail && onPage(event.target) && marginDirection(event));
      if (direction) turn(direction);
    },
    { capture: true },
  );

  let lastWheel = 0,
    sum = 0,
    locked = false;
  listen(
    host,
    'wheel',
    (event) => {
      if (drag || Math.abs(event.deltaX) <= Math.abs(event.deltaY) || !allowed(event)) return;
      // 动画期间纸面不参与命中，触控板的惯性事件会落在其父层。
      const overMovingPaper =
        event.target === paper.parentElement && paper.classList.contains('spread-moving');
      if (!overMovingPaper && !buttonDirection(event.target) && !onPage(event.target)) return;
      event.preventDefault();
      // 同一次轻扫只翻一幅。惯性事件也延长锁定，直至触控板短暂静止。
      if (event.timeStamp - lastWheel > 165) {
        sum = 0;
        locked = false;
      }
      lastWheel = event.timeStamp;
      if (locked || (overMovingPaper && !sweep)) return;
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? paper.clientWidth : 1;
      sum += event.deltaX * scale;
      // 像素级横扫先跟手，连续事件中的反向位移可以收回预览。
      // 滚轮没有可靠的抬手事件，短暂停顿后按原有轻扫阈值决定去留。
      if (sweep || (host.classList.contains('spread-slide') && event.deltaMode === 0)) {
        if (!sweep) {
          if (Math.abs(sum) < 7) return;
          const direction = Math.sign(sum);
          if (!start(direction)) {
            locked = true;
            return;
          }
          sweep = { direction, width: paper.getBoundingClientRect().width };
        }
        const distance = Math.max(0, sum * sweep.direction);
        move(Math.min(1, distance / sweep.width));
        win.clearTimeout(sweep.timer);
        if (distance >= Math.min(146, sweep.width * 0.18)) stopSweep(true);
        else sweep.timer = win.setTimeout(() => stopSweep(distance > 42 && allowed()), 85);
      } else if (Math.abs(sum) > 42) {
        locked = true;
        turn(Math.sign(sum));
      }
    },
    { passive: false },
  );
  return cancelDrag;
}
