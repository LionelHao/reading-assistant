import assert from 'node:assert/strict';
import test from 'node:test';
import { animateTurn, slideLayers } from '../src/renderer/spread-motion.js';

test('082 AC-1 页面阴影和下层露出共用同一进度，后退与前进互逆', () => {
  const layers = [{ animationName: 'slide-sheet' }, { animationName: 'slide-below' }];
  const other = { animationName: 'unrelated', currentTime: 77 };
  const container = { getAnimations: () => [...layers, other] };
  slideLayers(container, true)(0.25);
  assert.deepEqual(
    layers.map((a) => a.currentTime),
    [250, 250],
  );
  slideLayers(container, false)(0.75);
  assert.deepEqual(
    layers.map((a) => a.currentTime),
    [250, 250],
  );
  assert.equal(other.currentTime, 77);
});

test('082 AC-2 快照就绪后才计算滑动时间，提前打断只收尾一次', async (t) => {
  const frames = new Map();
  let id = 0;
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(++id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = (key) => frames.delete(key);
  t.after(() => {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  function tick(now) {
    const [key, callback] = frames.entries().next().value;
    frames.delete(key);
    callback(now);
  }
  const positions = [],
    commits = [];
  const ready = Promise.withResolvers();
  const begin = (gate) =>
    animateTurn(
      'slide',
      (t) => positions.push(t),
      (commit) => commits.push(commit),
      gate,
    );
  const motion = begin(ready.promise);
  motion.finish(true);
  assert.equal(frames.size, 0);
  ready.resolve();
  await ready.promise;
  tick(5000);
  assert.equal(positions.at(-1), 0);
  tick(5270);
  assert.ok(positions.at(-1) > 0.5 && positions.at(-1) < 1);
  tick(5540);
  assert.equal(positions.at(-1), 1);
  assert.deepEqual(commits, [true]);
  const late = Promise.withResolvers();
  const cancelled = begin(late.promise);
  cancelled.move(0.12);
  cancelled.finish(false);
  cancelled.stop();
  late.resolve();
  await late.promise;
  assert.deepEqual(commits, [true, false]);
  assert.equal(frames.size, 0);
});
