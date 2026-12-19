import { element } from './reflection-fields.js';

function translate(flow, offset) {
  flow.style.transform = 'translate3d(' + -offset + 'px,0,0)';
}

// 滑动直接平移浏览器已经排好的连续分栏。纸张效果才需要分别裁出背页和翻动的纸。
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

export function createMotion({ paper, flow, step, columns, from, to, effect, done }) {
  const paint =
    effect === 'turn'
      ? fold({ paper, flow, step, columns, from, to })
      : effect === 'slide'
        ? (t) => translate(flow, (from + t * (to - from)) * step)
        : () => {};
  paper.classList.add('spread-moving');
  return animateTurn(effect, paint, (committing) => {
    paper.querySelector('.spread-turn')?.remove();
    paper.classList.remove('spread-moving');
    translate(flow, (committing ? to : from) * step);
    done(committing);
  });
}

// 图文分栏和 PDF 原页共用跟手、提交、回弹的节奏。
export function animateTurn(effect, paint, done) {
  let progress = 0;
  let frame;
  let committing = false;
  function stop() {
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
      const duration = commit ? (effect === 'turn' ? 505 : 355) * (1 - progress * 0.65) : 205;
      const start = performance.now();
      function tick(time) {
        const t = Math.min(1, Math.max(0, (time - start) / duration));
        const ease = progress === 0 ? t * t * (3 - 2 * t) : 1 - (1 - t) ** 3;
        paint(progress + (end - progress) * ease);
        if (t < 1) frame = requestAnimationFrame(tick);
        else stop();
      }
      frame = requestAnimationFrame(tick);
    },
  };
}
