import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');

async function fixture(t) {
  const { window } = new JSDOM(html, { pretendToBeVisual: true });
  const { document } = window;
  const $ = (selector) => document.querySelector(selector);
  const discussion = {};
  window.readingAssistant = { library: {}, discussion };
  Object.assign(globalThis, { document, window });
  const { createShelfHome } = await import('../src/renderer/shelf-home.js?' + crypto.randomUUID());
  const home = createShelfHome({ report() {} });
  t.after(() => {
    home.hide();
    window.close();
    delete globalThis.window;
    delete globalThis.document;
  });
  const items = [
    { id: 'a', kind: 'web', title: '晨光' },
    { id: 'b', kind: 'txt', title: '晚风' },
  ];
  const state = { items, locations: { a: { progress: 42 } }, starred: [] };
  home.show();
  function refresh(shelf) {
    discussion.indexStatus = async () => ({ shelf });
    document.dispatchEvent(new window.Event('visibilitychange'));
    return settle();
  }
  function quiet() {
    assert.equal($('#shelf-index').hidden, true);
    assert.equal($('#shelf-index-status').textContent, '');
    assert.equal($('#retry-index').hidden, true);
    assert.equal($('.book-index:not([hidden])'), null);
    assert.equal($('.book-index[aria-label], .book-index[title]'), null);
    assert.equal($('.book-progress span').style.width, '42%');
  }
  return { $, home, state, discussion, refresh, quiet };
}

const ready = { state: 'ready', total: 5, keywords: 5, indexed: 5 };
const complete = { documents: { a: ready, b: ready } };

test('072 AC-1 首次读取不闪现排队提示，就绪和无正文时不占位', async (t) => {
  const { home, state, discussion, quiet } = await fixture(t);
  const first = Promise.withResolvers();
  discussion.indexStatus = () => first.promise;
  home.setState(state);
  quiet();
  first.resolve({ shelf: { documents: { a: ready, b: { state: 'empty' } } } });
  await settle();
  quiet();
});

test('072 AC-2 单本处理和失败按需显示，重试恢复后清空旧标签并保留焦点', async (t) => {
  const { $, home, state, discussion, refresh, quiet } = await fixture(t);
  discussion.indexStatus = async () => ({ shelf: complete });
  home.setState(state);
  await settle();
  const card = $('[data-book="a"]');
  card.focus();
  await refresh({ documents: { a: { ...ready, state: 'indexing', indexed: 2 }, b: ready } });
  assert.equal($('#shelf-index').hidden, false);
  assert.equal($('#shelf-index-status').textContent, '1 份正在索引');
  assert.equal($('[data-index-book="a"]').hidden, false);
  assert.equal($('[data-index-book="a"]').textContent, '索引中 · 2/5');
  assert.equal($('[data-index-book="b"]').hidden, true);
  assert.equal(document.activeElement, card);
  await refresh({ documents: { a: { state: 'failed' }, b: { state: 'partial' } } });
  assert.equal($('#shelf-index-status').textContent, '2 份索引异常');
  assert.equal($('[data-index-book="a"]').textContent, '索引失败');
  assert.equal($('[data-index-book="b"]').textContent, '索引不完整');
  assert.equal($('#retry-index').hidden, false);
  const retry = Promise.withResolvers();
  discussion.retryIndex = () => retry.promise;
  discussion.indexStatus = async () => ({ shelf: complete });
  $('#retry-index').click();
  assert.equal($('#retry-index').disabled, true);
  retry.resolve(complete);
  await settle();
  quiet();
  assert.equal($('[data-index-book="a"]').textContent, '');
  assert.equal($('#retry-index').disabled, false);
});

test('072 AC-3 筛选不改变排队统计，服务故障只提示一次，清空书架不残留错误', async (t) => {
  const { $, home, state, discussion, refresh, quiet } = await fixture(t);
  discussion.indexStatus = async () => ({ shelf: { documents: { a: ready } } });
  home.setState(state);
  await settle();
  assert.equal($('[data-index-book="b"]').textContent, '等待索引');
  $('[data-filter="web"]').click();
  assert.equal($('.book-index:not([hidden])'), null);
  assert.equal($('#shelf-index-status').textContent, '1 份正在索引');
  $('[data-filter="all"]').click();
  const offline = { state: 'offline' };
  await refresh({ documents: { a: offline, b: offline } });
  assert.match($('#shelf-index-status').textContent, /向量服务离线/);
  assert.equal($('.book-index:not([hidden])'), null);
  await refresh({ ...complete, refreshFailed: true });
  assert.equal($('#shelf-index-status').textContent, '索引更新失败');
  discussion.indexStatus = async () => {
    throw Error('状态读取失败');
  };
  home.show();
  await settle();
  assert.equal($('#shelf-index-status').textContent, '无法读取索引状态');
  assert.equal($('#retry-index').hidden, false);
  await refresh(complete);
  quiet();
  await refresh({ ...complete, refreshFailed: true });
  home.setState({ ...state, items: [] });
  assert.equal($('#shelf-index').hidden, true);
  assert.equal($('#shelf-index-status').textContent, '');
});
