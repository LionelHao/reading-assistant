import { element } from './reflection-fields.js';

function translate(flow, offset) {
  flow.style.transform = 'translate3d(' + -offset + 'px,0,0)';
}

// 纸页翻转分别裁出背页和翻动的纸。
function fold({ paper, flow, step, columns, from, to }) {
  const turn = element('div', 'spread-turn');
  turn.inert = true;
  turn.setAttribute('aria-hidden', 'true');
  const right = columns - 1;
  const lower = Math.min(from, to);
  const upper = Math.max(from, to);
  const leaf = element('div', 'spread-leaf');
  const under = element('div', 'spread-under');
  function face(container) {
    const copy = flow.cloneNode(true);
    copy.removeAttribute('id');
    for (const node of copy.querySelectorAll('[id]')) node.removeAttribute('id');
    container.append(copy);
    container.style.width = step + 'px';
    return copy;
  }
  // 后页在右，原来的左页留在下方。翻回时逆放同一个过程。
  translate(flow, lower * step);
  translate(face(under), (upper + right) * step);
  const moving = face(leaf);
  turn.append(under, leaf);
  paper.append(turn);
  let back;
  return (fraction) => {
    const t = from < to ? fraction : 1 - fraction;
    const reverse = columns === 2 && t > 0.5;
    if (reverse !== back) {
      back = reverse;
      translate(moving, (back ? upper : lower + right) * step);
      leaf.classList.toggle('reverse', back);
    }
    const angle = (columns === 2 ? 180 : 90) * t;
    leaf.style.transform = 'rotateY(' + (back ? 180 - angle : -angle) + 'deg)';
    leaf.style.setProperty('--depth', String(Math.sin(Math.PI * t)));
  };
}

// 图文可视区的快照和 PDF 的现有画布使用相同的两条暂停动画。
// 向前揭开上层，向后按相反顺序盖回；始终只有上层右边缘投影。
export function slideLayers(container, forward) {
  const layers = container
    .getAnimations({ subtree: true })
    .filter(
      (animation) => animation.animationName === 'slide-sheet' || animation.animationName === 'slide-below',
    );
  if (layers.length !== 2) return null;
  return (t) => {
    for (const layer of layers) layer.currentTime = 1000 * (forward ? t : 1 - t);
  };
}

function slide({ paper, viewport, flow, step, from, to, showFolio, done }) {
  let progress = 0;
  let paint;
  let closed = false;
  let transition, ready;
  const forward = to > from;
  const fallback = (t) => {
    translate(flow, (from + t * (to - from)) * step);
    showFolio(t < 0.5 ? from : to);
  };
  const reset = () => {
    transition?.skipTransition();
    viewport.classList.remove('slide-forward', 'slide-backward');
  };
  // 只截取纸面，不冻结工具栏或讨论区，也不复制或重新排版整本书。
  if (viewport.startViewTransition) {
    viewport.classList.add(forward ? 'slide-forward' : 'slide-backward');
    transition = viewport.startViewTransition(() => {
      if (closed) return;
      translate(flow, to * step);
      showFolio(to);
    });
    ready = transition.ready.then(() => {
      if (closed) return;
      paint = slideLayers(viewport, forward);
      if (!paint) useFallback();
      else paint(progress);
    }, useFallback);
  } else useFallback();
  function useFallback() {
    if (closed) return;
    reset();
    paint = fallback;
    paint(progress);
  }
  return animateTurn(
    'slide',
    (t) => {
      progress = t;
      paint?.(t);
    },
    (commit) => {
      closed = true;
      reset();
      if (!commit) showFolio(from);
      paper.classList.remove('spread-moving');
      translate(flow, (commit ? to : from) * step);
      done(commit);
    },
    ready,
  );
}

export function createMotion(options) {
  const { paper, flow, step, from, to, effect, done } = options;
  if (effect === 'slide') {
    paper.classList.add('spread-moving');
    return slide(options);
  }
  const paint = effect === 'turn' ? fold(options) : () => {};
  paper.classList.add('spread-moving');
  return animateTurn(effect, paint, (committing) => {
    paper.querySelector('.spread-turn')?.remove();
    paper.classList.remove('spread-moving');
    translate(flow, (committing ? to : from) * step);
    done(committing);
  });
}

// 图文分栏和 PDF 原页共用跟手、提交、回弹的节奏。
export function animateTurn(effect, paint, done, ready) {
  let progress = 0;
  let frame;
  let committing = false;
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(frame);
    done(committing);
  }
  function move(t) {
    progress = t;
    paint(t);
  }
  move(0);
  return {
    move,
    stop,
    finish(commit) {
      committing = commit;
      const end = commit ? 1 : 0;
      if (effect === 'none' || progress === end) return stop();
      const duration = commit ? (effect === 'turn' ? 505 : 540) * (1 - progress * 0.65) : 205;
      // 局部快照可能跨多帧才就绪。长文排版耗时不能抵扣滑动时间。
      let start = effect === 'slide' ? undefined : performance.now();
      function tick(time) {
        start ??= time;
        const t = Math.min(1, Math.max(0, (time - start) / duration));
        const ease =
          progress !== 0
            ? 1 - (1 - t) ** 3
            : effect === 'slide'
              ? 1 - (1 + 5 * t) * (1 - t) ** 5
              : t * t * (3 - 2 * t);
        paint(progress + (end - progress) * ease);
        if (t < 1) frame = requestAnimationFrame(tick);
        else stop();
      }
      if (ready) {
        ready.then(() => {
          if (!stopped) frame = requestAnimationFrame(tick);
        });
      } else frame = requestAnimationFrame(tick);
    },
  };
}
