import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { bindSpreadInput } from '../src/renderer/spread-input.js';

function fixture(t, atStart = false) {
  const { window } = new JSDOM(`
    <header class="writing-toolbar"><button id="back">书架</button></header>
    <main><button id="prev">上一幅</button>
      <article style="--spread-pad:60px"><p>原文</p><mark>标注</mark><pre style="overflow-x:auto">代码</pre></article>
      <button id="next">下一幅</button><input type="range"><select></select></main>
    <aside><textarea></textarea><button id="reply">讨论</button></aside><dialog></dialog>
  `);
  t.after(() => window.close());
  const doc = window.document;
  const $ = (selector) => doc.querySelector(selector);
  const controller = new window.AbortController();
  const calls = [];
  const paper = $('article');
  paper.getBoundingClientRect = () => ({ left: 100, right: 1100, width: 1000 });
  Object.defineProperty($('pre'), 'scrollWidth', { value: 1200 });
  const cancel = bindSpreadInput({
    host: $('main'),
    paper,
    previous: $('#prev'),
    next: $('#next'),
    enabled: () => !$('#back').disabled,
    signal: controller.signal,
    start: (direction) => {
      if (atStart && direction === -1) return false;
      calls.push(['start', direction]);
      return true;
    },
    move: (p) => calls.push(['move', p]),
    finish: (done) => calls.push(['finish', done]),
    jump: (target) => calls.push(['jump', target]),
    turn: (direction) => calls.push(['turn', direction]),
  });
  const init = { bubbles: true, cancelable: true };
  function key(target, key, extra) {
    return $(target).dispatchEvent(new window.KeyboardEvent('keydown', { ...init, key, ...extra }));
  }
  function pointer(type, target, x, pointerType = 'mouse', y = 50) {
    const event = new window.MouseEvent(type, { ...init, clientX: x, clientY: y, detail: 1 });
    Object.assign(event, { pointerId: 1, isPrimary: true, pointerType });
    $(target).dispatchEvent(event);
  }
  function wheel(x, time, extra = {}, target = 'p') {
    const event = new window.WheelEvent('wheel', { ...init, deltaX: x, ...extra });
    Object.defineProperty(event, 'timeStamp', { value: time });
    return $(target).dispatchEvent(event);
  }
  return { $, calls, key, pointer, wheel, cancel, controller, window };
}

test('074 AC-2 快捷键不截获讨论、组词、表单、模态框和组合键，拆除后解绑', (t) => {
  const { $, calls, key, window, controller } = fixture(t);
  assert.equal(key('#back', 'ArrowRight'), false);
  key('p', 'PageUp');
  key('body', 'End');
  key('body', 'Home');
  assert.deepEqual(calls.splice(0), [
    ['turn', 1],
    ['turn', -1],
    ['jump', 'last'],
    ['jump', 'first'],
  ]);
  for (const target of ['textarea', '#reply', 'input', 'select', 'pre']) assert.ok(key(target, 'ArrowRight'));
  for (const extra of ['ctrlKey', 'altKey', 'metaKey', 'shiftKey', 'isComposing'])
    assert.ok(key('p', 'ArrowLeft', { [extra]: true }));
  $('dialog').open = true;
  assert.ok(key('body', 'End'));
  $('dialog').open = false;
  $('#back').disabled = true;
  assert.ok(key('body', 'Home'));
  $('#back').disabled = false;
  window.dispatchEvent(new window.Event('blur'));
  assert.ok(key('body', 'ArrowRight'));
  window.dispatchEvent(new window.Event('focus'));
  controller.abort();
  $('#next').click();
  assert.ok(key('body', 'ArrowRight'));
  assert.deepEqual(calls, []);
});

test('074 AC-2 按钮和两侧留白都可翻页，短拖回弹，拖动结束不再触发点击', (t) => {
  const { $, calls, pointer } = fixture(t);
  $('#prev').click();
  $('#next').click();
  $('p').click();
  for (const x of [110, 500, 1090]) pointer('click', 'article', x);
  pointer('click', 'mark', 110);
  assert.deepEqual(calls.splice(0), [
    ['turn', -1],
    ['turn', 1],
    ['turn', -1],
    ['turn', 1],
  ]);
  for (const [target, x, end, expected] of [
    ['article', 1090, 1060, false],
    ['#next', 1120, 820, true],
  ]) {
    pointer('pointerdown', target, x);
    pointer('pointermove', 'p', end);
    pointer('pointerup', 'p', end);
    pointer('click', target, x);
    assert.deepEqual(calls.splice(0), [
      ['start', 1],
      ['move', (x - end) / 1000],
      ['finish', expected],
    ]);
  }
});

test('074 AC-2 触摸可从正文横扫，边界、垂直移动、失焦或重排时中断手势', (t) => {
  const { calls, pointer, cancel, window } = fixture(t, true);
  pointer('pointerdown', 'p', 510, 'touch');
  pointer('pointermove', 'p', 780, 'touch');
  pointer('pointerup', 'p', 780, 'touch');
  pointer('pointerdown', 'p', 510, 'touch');
  pointer('pointermove', 'p', 430, 'touch', 300);
  assert.deepEqual(calls, []);
  for (const end of ['完成', '重排', '失焦']) {
    pointer('pointerdown', 'p', 510, 'touch');
    pointer('pointermove', 'p', 300, 'touch');
    if (end === '重排') cancel();
    if (end === '失焦') window.dispatchEvent(new window.Event('blur'));
    pointer('pointerup', 'p', 300, 'touch');
    const expected = [
      ['start', 1],
      ['move', 0.21],
    ];
    if (end !== '重排') expected.push(['finish', end === '完成']);
    assert.deepEqual(calls.splice(0), expected);
  }
});

test('074 AC-2 触控板同一次轻扫只翻一幅，不接管纵滚、缩放、宽表格和正文选择', (t) => {
  const { $, calls, pointer, key, wheel, window } = fixture(t);
  assert.ok(wheel(120, 100, { deltaY: 150 }));
  assert.ok(wheel(120, 110, { ctrlKey: true }));
  assert.ok(wheel(120, 120, {}, 'pre'));
  pointer('pointerdown', 'p', 680);
  pointer('pointermove', 'p', 280);
  pointer('pointerup', 'p', 280);
  window.getSelection().selectAllChildren($('p'));
  assert.ok(wheel(120, 130));
  assert.ok(key('body', 'PageDown'));
  assert.deepEqual(calls, []);
  window.getSelection().removeAllRanges();
  for (const time of [200, 250, 310, 430, 510]) assert.equal(wheel(30, time), false);
  wheel(-99, 800);
  assert.deepEqual(calls, [
    ['turn', 1],
    ['turn', -1],
  ]);
});

test('074 AC-2 滑动期间惯性事件落到纸面父层也要延续这一轮轻扫', (t) => {
  const { $, calls, wheel } = fixture(t);
  wheel(68, 100);
  $('article').classList.add('spread-moving');
  for (const time of [180, 270, 345, 420]) assert.equal(wheel(52, time, {}, 'main'), false);
  $('article').classList.remove('spread-moving');
  wheel(46, 500);
  wheel(20, 575);
  assert.deepEqual(calls, [['turn', 1]]);
  wheel(-64, 850);
  assert.deepEqual(calls, [
    ['turn', 1],
    ['turn', -1],
  ]);
});

test('082 AC-2 滑动横扫跟手，反向收回后回弹，惯性只能提交一幅', async (t) => {
  const { $, calls, wheel, window } = fixture(t);
  $('main').classList.add('spread-slide');
  const pause = () => new Promise((resolve) => window.setTimeout(resolve, 110));
  wheel(60, 200);
  $('article').classList.add('spread-moving');
  wheel(-44, 226, {}, 'main');
  await pause();
  assert.deepEqual(calls.splice(0), [
    ['start', 1],
    ['move', 0.06],
    ['move', 0.016],
    ['finish', false],
  ]);
  $('article').classList.remove('spread-moving');
  wheel(-29, 600);
  wheel(-140, 660);
  wheel(-180, 740);
  wheel(-14, 850);
  assert.deepEqual(calls.splice(0), [
    ['start', -1],
    ['move', 0.029],
    ['move', 0.169],
    ['finish', true],
  ]);
  wheel(74, 1100);
  await pause();
  assert.deepEqual(calls, [
    ['start', 1],
    ['move', 0.074],
    ['finish', true],
  ]);
});

test('082 AC-2 横扫时失焦、打开弹窗或重排不延迟提交，非滑动模式沿用阈值', async (t) => {
  const { $, calls, wheel, cancel, window } = fixture(t);
  $('main').classList.add('spread-slide');
  wheel(60, 200);
  window.dispatchEvent(new window.Event('blur'));
  window.dispatchEvent(new window.Event('focus'));
  wheel(60, 500);
  cancel();
  wheel(60, 800);
  $('dialog').open = true;
  await new Promise((resolve) => window.setTimeout(resolve, 110));
  assert.deepEqual(calls.splice(0), [
    ['start', 1],
    ['move', 0.06],
    ['finish', false],
    ['start', 1],
    ['move', 0.06],
    ['start', 1],
    ['move', 0.06],
    ['finish', false],
  ]);
  $('dialog').open = false;
  $('main').classList.remove('spread-slide');
  wheel(60, 1100);
  assert.deepEqual(calls, [['turn', 1]]);
});
