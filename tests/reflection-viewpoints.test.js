import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const book = { id: 'book1', title: '古画修复札记', kind: 'pdf' };
const entry = {
  id: 'first',
  document: book.id,
  documentTitle: '原题名',
  sessionId: 'discussion',
  title: '保留空白 <img src=x>',
  markdown: '试过之后可以不留下颜色。\n<script>示例</script>',
  anchor: { text: '试色片', page: 17, scroll: 310, start: 8, end: 11 },
  created: '2026-05-06T13:00:00Z',
  status: 'published',
  url: 'https://github.com/example/notes/blob/main/viewpoint.md',
};

async function fixture(t, read, navigate) {
  const { window } = new JSDOM(html);
  const { document } = window;
  const original = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window, document });
  const unrequested = t.mock.fn();
  t.after(() => {
    window.close();
    Object.assign(globalThis, original);
    assert.equal(unrequested.mock.callCount(), 0);
  });
  const $ = (selector) => document.querySelector(selector);
  const dialog = $('#reflection-dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
    dialog.dispatchEvent(new window.Event('close'));
  };
  const viewpoints = t.mock.fn(read);
  const openLink = t.mock.fn(async () => {});
  const openSource = t.mock.fn(navigate ?? (async () => {}));
  const api = {
    sync: { viewpoints, configure: unrequested, retry: unrequested },
    library: { openLink },
    settings: {
      companions: async () => ({
        profiles: [{ id: 'wenchuan', name: '问川' }],
        preferences: { defaultId: 'wenchuan' },
      }),
    },
    reflection: {
      snapshot: async () => ({ questions: [], marks: [], reviews: [] }),
      start: unrequested,
      research: unrequested,
      change: unrequested,
      publish: unrequested,
    },
  };
  window.readingAssistant = api;
  const { createReflectionPanel } = await import('../src/renderer/reflection-panel.js');
  const panel = createReflectionPanel(api, { getBooks: () => [book], openSource });
  function notify(status) {
    const detail = { jobs: [{ id: entry.id, kind: 'archive', status }] };
    window.dispatchEvent(new window.CustomEvent('reading-sync-status', { detail }));
  }
  function button(label, parent = dialog) {
    const result = [...parent.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
    assert.ok(result, '找不到按钮 ' + label);
    return result;
  }
  const visit = () => $('#reflection-nav [data-view="viewpoints"]').click();
  const cards = () => [...document.querySelectorAll('#viewpoints-list details[data-viewpoint]')];
  return { $, panel, dialog, notify, button, visit, cards, viewpoints, openLink, openSource };
}

test('047 AC-1 书架和书旁默认发起回顾，只在进入阅读观点时读本机队列', async (t) => {
  const { $, panel, visit, dialog, notify, viewpoints } = await fixture(t, async () => []);
  const { createShelfHome } = await import('../src/renderer/shelf-home.js');
  const shelf = createShelfHome({});
  shelf.setState({ items: [book], locations: {}, starred: [] });
  shelf.show();
  notify('queued');
  await settle();
  assert.ok($('#book-grid [data-book]'));
  assert.equal(viewpoints.mock.callCount(), 0);
  assert.equal($('#shelf-home .shelf-viewpoints, #shelf-home #viewpoints-list'), null);
  $('#open-reflection').click();
  await settle();
  notify('queued');
  assert.ok($('#reflection-form'));
  assert.equal(viewpoints.mock.callCount(), 0);
  visit();
  await settle();
  assert.equal($('#reflection-nav [aria-current="page"]').textContent, '阅读观点');
  const status = $('#viewpoints-status');
  assert.ok(!status.hidden && status.textContent.includes('观点'));
  assert.equal(viewpoints.mock.callCount(), 1);
  $('#reflection-close').click();
  assert.equal(dialog.open, false);
  notify('working');
  await panel.open({ session: entry.sessionId });
  assert.ok($('#reflection-form'));
  assert.equal(viewpoints.mock.callCount(), 1);
  visit();
  await settle();
  assert.equal(viewpoints.mock.callCount(), 2);
});

test('047 AC-2 保留来源、选区和顺序，缺书仍可读，只有点击才跳转', async (t) => {
  const missing = {
    ...entry,
    id: 'second',
    document: 'gone',
    documentTitle: '录音剪辑手记',
    title: '保留母带',
    markdown: '留存原始录音。',
    anchor: { text: '原声', page: null },
    status: 'review',
    url: undefined,
  };
  const { $, panel, dialog, button, visit, cards, openLink, openSource } = await fixture(t, async () => [
    entry,
    missing,
  ]);
  await panel.open();
  visit();
  await settle();
  const [current, unavailable] = cards();
  assert.deepEqual(
    cards().map((card) => card.dataset.viewpoint),
    [entry.id, missing.id],
  );
  current.querySelector('summary').click();
  assert.ok(current.open);
  assert.ok(current.textContent.includes(entry.title) && current.textContent.includes(entry.markdown));
  assert.equal(current.querySelector('img, script'), null);
  assert.match(current.textContent, /古画修复札记.*17\s*页/s);
  unavailable.querySelector('summary').click();
  assert.match(unavailable.textContent, /录音剪辑手记/);
  assert.ok(unavailable.textContent.includes(missing.markdown));
  assert.match(unavailable.textContent, /合入/);
  const disabled = button('回到原文', unavailable);
  assert.ok(disabled.disabled);
  assert.match(disabled.title + unavailable.textContent, /不在书架|已移除|找不到|不可用/);
  disabled.click();
  assert.equal(openSource.mock.callCount(), 0);
  assert.equal(openLink.mock.callCount(), 0);
  button('查看 GitHub 观点', current).click();
  await settle();
  assert.deepEqual(
    openLink.mock.calls.map((call) => call.arguments),
    [[entry.url]],
  );
  assert.equal(dialog.open, true);
  button('回到原文', current).click();
  await settle();
  assert.deepEqual(
    openSource.mock.calls.map((call) => call.arguments),
    [[{ ...entry.anchor, kind: 'library', document: entry.document, discussionId: entry.sessionId }]],
  );
  assert.equal(dialog.open, false);
  assert.equal(document.activeElement, $('#reading-pane'));
});

test('047 AC-2 跳转原文失败时保留观点页和继续浏览的能力', async (t) => {
  const { $, panel, visit, button, dialog } = await fixture(
    t,
    async () => [entry],
    async () => {
      throw Error('无法打开引用资料。');
    },
  );
  await panel.open();
  visit();
  await settle();
  $('#viewpoints-list summary').click();
  button('回到原文').click();
  await settle();
  assert.equal(dialog.open, true);
  assert.match(dialog.textContent, /无法打开|跳转失败|未能打开/);
  $('[data-view="reviews"]').click();
  assert.equal($('#viewpoints-list'), null);
});

test('047 AC-3 读取失败可重试，归档状态变化保留展开项，离开后不刷新', async (t) => {
  let result;
  const { $, panel, notify, visit, cards, viewpoints, dialog } = await fixture(t, async () => {
    if (!result) throw Error('读取观点失败');
    return result;
  });
  await panel.open();
  visit();
  await settle();
  assert.match(dialog.textContent, /失败|未能|无法/);
  result = [{ ...entry, status: 'failed', url: undefined }];
  const retry = [...$('#reflection-content').querySelectorAll('button')].find((b) =>
    /重试|重新/.test(b.textContent),
  );
  assert.ok(retry);
  retry.click();
  await settle();
  const [first] = cards();
  first.querySelector('summary').click();
  assert.match(first.textContent, /失败|重试/);
  result = [entry];
  notify('published');
  await settle();
  assert.ok(cards()[0].open);
  assert.match(cards()[0].textContent, /查看 GitHub 观点/);
  $('[data-view="new"]').click();
  const reads = viewpoints.mock.callCount();
  notify('queued');
  await settle();
  assert.equal(viewpoints.mock.callCount(), reads);
  assert.ok($('#reflection-form'));
});

test('047 AC-3 旧响应晚到、切页和关闭后重新进入不会串用列表或错误', async (t) => {
  const requests = [];
  const { $, panel, dialog, visit, notify } = await fixture(t, () => {
    const pending = Promise.withResolvers();
    requests.push(pending);
    return pending.promise;
  });
  await panel.open();
  visit();
  await settle();
  notify('working');
  await settle();
  requests[1].resolve([entry]);
  await settle();
  requests[0].resolve([{ ...entry, title: '过期观点' }]);
  await settle();
  assert.ok($('#viewpoints-list').textContent.includes(entry.title));
  assert.doesNotMatch(dialog.textContent, /过期观点/);
  notify('published');
  await settle();
  $('[data-view="new"]').click();
  assert.ok($('#reflection-form'));
  requests[2].reject(Error('上次请求失败'));
  await settle();
  assert.doesNotMatch(dialog.textContent, /上次请求失败/);
  visit();
  await settle();
  $('#reflection-close').click();
  await panel.open();
  visit();
  await settle();
  requests[4].resolve([]);
  await settle();
  requests[3].resolve([entry]);
  await settle();
  assert.ok(!dialog.textContent.includes(entry.title));
  assert.equal($('#viewpoints-status').hidden, false);
});
