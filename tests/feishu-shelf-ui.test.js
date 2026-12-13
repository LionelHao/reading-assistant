import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

test('飞书待验证和失败任务可从书架续办，后台入架保留当前阅读位置', async t => {
  const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(html);
  const { document, Option, NodeFilter } = window;
  const globals = {
    window, document, Option, NodeFilter,
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    CSS: { highlights: new Map() },
  };
  Object.assign(globalThis, globals);
  t.after(() => {
    window.close();
    for (const name of Object.keys(globals)) delete globalThis[name];
  });
  const $ = selector => document.querySelector(selector);
  const first = { id: 'a', kind: 'web', title: '已在阅读', source: 'https://example.org/story' };
  const shelf = { items: [first], starred: [], locations: {} };
  const pending = ['verification', 'failed', 'retry'].map((state, position) => ({
    mid: 'om_batch', position, state, host: 'mp.weixin.qq.com', createdMs: 1800000000000,
  }));
  const calls = [];
  let notify;
  window.readingAssistant = {
    refreshCloud: async () => ({ message: '' }), onCloudChange() {},
    sync: { viewpoints: async () => [] }, discussion: { list: async () => [] },
    library: {
      list: async () => structuredClone(shelf),
      get: async () => ({ item: first, body: { html: '<p>当前文章正文</p>' }, location: { scroll: 184 } }),
      saveLocation: async () => {},
    },
    inbox: {
      onChange: callback => { notify = callback; },
      list: async () => structuredClone(pending),
      resume: async (...args) => { calls.push(args); },
    },
  };
  await import('../src/renderer/shelf.js');
  assert.match($('#shelf-inbox').textContent, /稍后自动重试/);
  const buttons = [...document.querySelectorAll('#shelf-inbox button')];
  assert.deepEqual(buttons.map(button => button.textContent), ['打开微信验证', '重新导入']);
  for (const button of buttons) button.click();
  await settle();
  assert.deepEqual(calls, [['om_batch', 0], ['om_batch', 1]]);
  $('[data-book="a"]').click();
  await settle();
  assert.equal($('#document-body').textContent, '当前文章正文');
  const focus = document.activeElement;
  pending.length = 0;
  shelf.items.unshift({ id: 'b', kind: 'web', title: '新文章' });
  notify();
  await settle();
  assert.equal($('#shelf-inbox').hidden, true);
  assert.equal($('#shelf-home').hidden, true);
  assert.equal($('#reader-view').hidden, false);
  assert.equal($('#document-body').textContent, '当前文章正文');
  assert.equal($('#reading-pane').scrollTop, 184);
  assert.equal(document.activeElement, focus);
  assert.match($('#book-grid').textContent, /新文章/);
  assert.match($('#shelf-items').textContent, /新文章/);
});
