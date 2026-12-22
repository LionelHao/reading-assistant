import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createVaultWorkspace } from '../src/main/application/vault-workspace.ts';
import { checkWorkspaceRequest } from '../src/main/application/workspace.ts';
import { workspaceActions } from '../src/main/bootstrap/workspace.js';
import { workspaceAPI } from '../src/renderer/mobile/api.js';
import { openVault } from '../src/renderer/mobile/vault.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function setup(t) {
  const { window } = new JSDOM('<div id="mobile-root"></div>', { pretendToBeVisual: true });
  const { document } = window;
  globalThis.document = document;
  t.after(() => {
    delete globalThis.document;
    window.close();
  });
  Object.defineProperties(window.HTMLElement.prototype, {
    clientWidth: { value: 375 },
    clientHeight: { value: 530 },
  });
  const files = [
    ['30-Knowledge/甲.md', '# 甲\n\n[[乙]]'],
    ['30-Knowledge/乙.md', '# 乙\n\n<script>bad()</script>\n\n[[2026-12-21]]'],
    ['Daily/2026-12-21.md', '# 日记\n\n回顾'],
  ].map(([path, raw], i) => ({ path, raw, oid: String(i).repeat(40) }));
  let draft = null;
  const writes = [],
    commits = [],
    exits = [],
    notices = [];
  const service = createVaultWorkspace({
    read: async () => ({
      files,
      paths: files.map((f) => f.path),
      sha: 'a'.repeat(40),
      otherCount: 0,
      status: '已核对私人库',
    }),
    drafts: {
      read: () => draft,
      write: (next) => {
        writes.push(next);
        draft = next;
      },
    },
    publish: async (change) => {
      commits.push(change);
      const oid = 'b'.repeat(40);
      files.push({ path: change.path, raw: change.raw, oid });
      return { oid, commit: 'd'.repeat(40), unchanged: false };
    },
    checkText() {},
    refresh() {},
    token: () => crypto.randomUUID(),
    now: () => new Date(2026, 11, 21, 9, 10),
  });
  const run = workspaceActions({ vault: service });
  const session = crypto.randomUUID();
  const api = workspaceAPI(async (method, ...args) => {
    const packet = JSON.stringify({ method, args, session, requestId: crypto.randomUUID() });
    const request = checkWorkspaceRequest(JSON.parse(packet));
    const response = await run(session, request, new AbortController().signal);
    if (response.message) throw Error(response.message);
    return JSON.parse(JSON.stringify(response.value));
  });
  await openVault(
    api,
    () => exits.push(true),
    (text) => notices.push(text),
  );
  const $ = (q) => document.querySelector(q);
  const click = (a) => $('[data-a="' + a + '"]').click();
  function input(q, text) {
    $(q).value = text;
    $(q).dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  return { window, $, click, input, api, service, exits, notices, commits, writes };
}

test('个人库共享同一份目录、链接和日历，单栏保留面板，图谱可拖动和双指缩放', async (t) => {
  const { window, $, click, input } = await setup(t);
  const pane = () => $('.vault-window').dataset.pane;
  click('pane:side');
  click('list:0');
  assert.equal(pane(), 'work');
  click('open:0');
  $('.copy .jump').click();
  assert.equal($('.sheet h1').textContent, '乙');
  assert.equal($('.copy script'), null);
  click('pane:rail');
  click('tab:out');
  assert.equal(pane(), 'rail');
  $('.rail .ref').click();
  assert.equal(pane(), 'work');
  click('pane:side');
  click('prev');
  assert.equal(pane(), 'side');
  assert.ok($('[data-a="day:2026-11-01"]'));
  click('search');
  input('.find', '甲');
  click('result:0');
  click('revision');
  assert.match($('.dialog').textContent, /30-Knowledge\/甲.md/u);
  click('close');
  click('local');
  const graph = $('.graph');
  graph.setPointerCapture = () => {};
  graph.getBoundingClientRect = () => ({ left: 0, right: 375, top: 0, bottom: 530 });
  const point = () => Number.parseFloat($('.graph [data-node="0"]').style.left);
  const first = point();
  const finger = (pointerId, clientX) => ({ pointerId, clientX, clientY: 265, target: graph });
  const frame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));
  graph.onpointerdown(finger(1, 110));
  graph.onpointermove(finger(1, 120));
  await frame();
  assert.equal(point(), first + 10);
  graph.onpointerdown(finger(2, 210));
  graph.onpointermove(finger(2, 300));
  await frame();
  assert.equal(point(), 120 + 2 * (first + 10 - 120));
  graph.onpointercancel(finger(2, 300));
  graph.onpointerup(finger(1, 120));
  click('reset');
  assert.equal(point(), first);
});

test('092 AC-5 · 面板与目录历史保持一致，关联和图谱菜单可往返且不写草稿', async (t) => {
  const { window, $, click, commits, writes } = await setup(t);
  const pane = '.pane-switch select';
  async function choose(selector, value) {
    const menu = $(selector);
    menu.value = value;
    assert.equal(menu.value, value);
    menu.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
  }
  assert.equal($(pane).getAttribute('aria-label'), '面板与工具');
  assert.equal($('.pane-switch button:not([hidden])'), null);
  await choose(pane, 'pane:side');
  assert.equal($('.vault-window').dataset.pane, 'side');
  click('list:0');
  await tick();
  assert.equal($(pane).value, 'pane:work');
  await choose('.chips select', 'sub:0:0');
  assert.equal($('.chips select').value, 'sub:0:0');
  click('open:0');
  await tick();
  assert.equal($('.sheet h1').textContent, '甲');
  await choose(pane, 'pane:rail');
  await choose('.line-tabs select', 'tab:out');
  assert.equal($(pane).value, 'pane:rail');
  assert.equal($('.line-tabs select').value, 'tab:out');
  assert.equal($('.status [data-a="back"]').disabled, false);
  click('back');
  await tick();
  assert.equal($('.chips select').value, 'sub:0:0');
  click('back');
  click('back');
  await tick();
  assert.equal($(pane).value, 'pane:side');
  click('forward');
  await tick();
  assert.equal($(pane).value, 'pane:work');
  await choose(pane, 'graph');
  const total = $('.graph').querySelectorAll('.nd').length;
  await choose('.legend select', 'filter:1');
  assert.equal($('.graph').querySelectorAll('.nd').length, 1);
  await choose('.legend select', 'filter:-1');
  assert.equal($('.graph').querySelectorAll('.nd').length, total);
  await choose(pane, 'today');
  assert.ok($('.dates'));
  const destinations = '.topline nav select';
  assert.equal($(destinations).value, '');
  await choose(destinations, 'today');
  assert.ok($('.dates'));
  assert.equal($(destinations).value, '');
  await choose(destinations, 'home');
  click('list:0');
  await tick();
  click('open:0');
  await tick();
  assert.ok($('.sheet h1'));
  await choose(destinations, 'home');
  assert.ok($('.entries'));
  assert.deepEqual(writes, []);
  assert.deepEqual(commits, []);
});

test('链接越界和撤权后隐藏原目录，快捷键不可找回旧内容，可重试或返回书架', async (t) => {
  const { window, $, click, api, exits } = await setup(t);
  const open = api.vaultOpen;
  api.vaultOpen = async () => {
    const next = await open();
    next.rows[0].links = [999];
    return next;
  };
  click('refresh');
  await tick();
  assert.match($('[role="alert"]').textContent, /关系不完整/u);
  api.vaultOpen = async () => {
    throw Error('设备已断开');
  };
  click('refresh');
  await tick();
  assert.match($('[role="alert"]').textContent, /设备已断开/u);
  $('.vault-window').dispatchEvent(new window.KeyboardEvent('keydown', { metaKey: true, key: 'o' }));
  assert.equal($('.find, .entries'), null);
  api.vaultOpen = open;
  click('refresh');
  await tick();
  assert.ok($('.entries'));
  click('exit');
  await tick();
  assert.equal($('#vaultWorkspace'), null);
  assert.equal(exits.length, 1);
});

test('连续输入合并保存，退出编辑时立即保存最后一笔', async (t) => {
  const { click, input, writes } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  click('quick');
  for (let i = 1; i <= 5; i++) {
    input('.editor', '第' + i + '次');
    t.mock.timers.tick(300);
    await tick();
  }
  assert.deepEqual(
    writes.map((d) => d.text),
    ['第5次'],
  );
  input('.editor', '第6次');
  click('close');
  await tick();
  assert.deepEqual(
    writes.map((d) => d.text),
    ['第5次', '第6次'],
  );
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(writes.length, 2);
});

test('另一设备接手后保存失败仍可复制、重试或确认离开，绝不覆盖另一端草稿', async (t) => {
  const { $, click, input, service, writes, notices, exits } = await setup(t);
  click('quick');
  input('.editor', '手机暂未保存');
  await service.open('ipad');
  service.draft('ipad', { kind: 'new', baseOid: null, text: '平板草稿', title: '平板', path: '' });
  click('close');
  await tick();
  assert.equal($('.editor').value, '手机暂未保存');
  click('exit');
  await tick();
  assert.equal(exits.length, 0);
  assert.match(notices[0], /重新打开/u);
  click('leave-unsaved');
  click('edit-again');
  assert.equal($('.editor').value, '手机暂未保存');
  assert.match($('.draft-state').textContent, /尚未保存/u);
  click('close');
  await tick();
  click('leave-unsaved');
  click('leave-confirm');
  click('exit');
  await tick();
  assert.equal(exits.length, 1);
  assert.deepEqual(
    writes.map((d) => d.text),
    ['平板草稿'],
  );
});

test('预览路径及回执必须匹配，失败保留输入，不自动发布，确认仅一次', async (t) => {
  const { $, click, input, api, commits } = await setup(t);
  click('quick');
  input('.editor', '记住这句话');
  const preview = api.vaultPreview,
    publish = api.vaultPublish;
  api.vaultPreview = async (next) => ({ ...(await preview(next)), path: '别处.md' });
  click('review');
  await tick();
  assert.equal($('.final-raw'), null);
  assert.match($('[role="alert"]').textContent, /核对写入目标/u);
  api.vaultPreview = preview;
  api.vaultPublish = async () => ({ message: '已提交' });
  click('review');
  await tick();
  assert.match($('.final-raw').textContent, /记住这句话/u);
  click('publish');
  await tick();
  assert.equal($('.editor').value, '记住这句话');
  assert.match($('[role="alert"]').textContent, /未能核实/u);
  api.vaultPublish = publish;
  click('review');
  await tick();
  assert.equal(commits.length, 0);
  click('publish');
  click('publish');
  await tick();
  assert.equal(commits.length, 1);
  assert.match($('.saved').textContent, /已写入私人库/u);
});
