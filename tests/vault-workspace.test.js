import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountVault } from '../src/renderer/vault/workspace.js';
import { createVaultWorkspace } from '../src/main/application/vault-workspace.ts';

const date = new Date(2026, 1, 25, 9, 31);
const quick = '00-Inbox/随手记.md';
const book = '20-Areas/阅读/书籍/阅读札记/';
const today = 'Daily/2026-02-25.md';
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sample = [
  ['50-Atlas/_index.md', '# 总索引\n\n|正文|分类|\n|---|---|\n|[[30-Knowledge/主题\\|去读这篇]]|阅读|'],
  [
    '30-Knowledge/主题.md',
    '---\ncreated: 2026-02-04\n---\n# 主题\n\n**正文** [日记](../Daily/2026-02-20.md)\n\n<img src="https://example.invalid/" onerror="alert(1)">\n![封面](https://example.invalid/icon)',
  ],
  ['Daily/2026-02-20.md', '# 2026-02-20\n\n提到主题。'],
  [quick, '# 随手记\n\n## 待整理\n- 2026-02-02 10:35 一条记录\n## 已整理\n保留'],
  ['90-Meta/templates/日记模板.md', '# {{date:YYYY-MM-DD}}\n\n## 今天\n{{date}}'],
  [book + '资料.md', '# 阅读札记\n\n[原文](原文.txt)'],
  [book + '讨论/A/第2轮.md', '## 第二轮\n### 提问\n再读一遍'],
  [book + '讨论/A/第1轮.md', '## 第一轮\n### 提问\n第一问'],
  [book + '讨论/B/第1轮.md', '## 第一轮\n### 提问\n另一场'],
  ['10-Projects/<&>/项目.md', '# 项目\n\n<script>bad()</script>'],
  ['20-Areas/阅读/其他.md', '# 其他资料'],
];
async function setup(t, entries = sample) {
  const { window } = new JSDOM('<div id="vaultWorkspace"></div>');
  const errors = [];
  window.addEventListener('error', (e) => {
    errors.push(e.message);
    e.preventDefault();
  });
  const root = window.document.querySelector('div');
  Object.defineProperties(window.HTMLElement.prototype, {
    clientWidth: {
      get() {
        return this.classList.contains('mini') ? 240 : 970;
      },
    },
    clientHeight: {
      get() {
        return this.classList.contains('mini') ? 160 : 600;
      },
    },
  });
  const files = entries.map(([path, raw], i) => ({ path, raw, oid: String(i).padStart(40, '0') }));
  let draft = null,
    exit = 0,
    published = [],
    handled = 0,
    controller;
  const service = createVaultWorkspace({
    read: async () => ({
      files,
      paths: files.map((f) => f.path).concat(book + '原文.txt'),
      sha: 'a'.repeat(40),
      status: '镜像已就绪',
    }),
    drafts: {
      read: () => draft,
      write: (d) => {
        draft = d;
      },
    },
    checkText: () => {},
    publish: async (change) => {
      published.push(change);
      const file = files.find((f) => f.path === change.path);
      const oid = 'b'.repeat(40);
      if (file) Object.assign(file, { raw: change.raw, oid });
      else files.push({ path: change.path, raw: change.raw, oid });
      return { oid, commit: 'c'.repeat(40), unchanged: false };
    },
    refresh() {
      handled++;
    },
    now: () => date,
    token: () => 'demo-token',
  });
  const api = {
    vaultOpen: () => service.open('frame'),
    vaultDraft: async (d) => service.draft('frame', d),
    vaultPreview: async (d) => service.preview('frame', d),
    vaultPublish: (token) => service.publish('frame', token),
  };
  const $ = (q) => root.querySelector(q);
  const all = (q) => Array.from(root.querySelectorAll(q));
  function click(key) {
    const element = $('[data-a="' + key + '"]');
    assert.ok(element, key);
    element.click();
  }
  function input(cls, value) {
    const element = $(cls);
    element.value = value;
    element.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  async function reload() {
    controller?.destroy();
    controller = mountVault(root, api, () => {
      exit++;
    });
    await controller.ready;
  }
  await reload();
  t.after(() => {
    controller.destroy();
    window.close();
    assert.deepEqual(errors, []);
  });
  return {
    $,
    all,
    click,
    input,
    api,
    window,
    reload,
    published,
    flush: () => controller.flush(),
    draft: () => draft,
    exits: () => exit,
    refreshes: () => handled,
  };
}

test('知识库分类、搜索、目录表格、反链和未链接提及可以导航，正文不执行 HTML 或加载外链', async (t) => {
  const { $, all, click, input, exits } = await setup(t);
  assert.equal(all('.entries .ref').length, 8);
  assert.equal($('.topline button').textContent, '返回书架');
  assert.match($('.status').textContent, /aaaaaaaa/);
  assert.match($('.entries [data-a="list:3"]').textContent, /1 份资料 · 2 场讨论 · 3 轮/);
  click('list:3');
  assert.equal(all('.book-row details details').length, 2);
  assert.equal(all('.book-row details .ref').length, 3);
  assert.match($('.book-row details .ref').textContent, /第一问/);
  assert.match($('.tbl').textContent, /其他资料/);
  click('open:6');
  assert.equal($('[data-a="edit"]'), null);
  click('home');
  click('open:0');
  assert.equal($('.copy table .jump').textContent, '去读这篇');
  $('.copy .jump').click();
  assert.equal($('.copy strong').textContent, '正文');
  assert.equal($('.copy .jump').textContent, '日记');
  assert.equal($('.copy img,.copy a,.copy script'), null);
  click('origin:0');
  assert.equal($('.pinpoint').textContent, '去读这篇');
  click('back');
  click('tab:plain');
  click('mention:2');
  assert.equal($('.pinpoint').textContent, '主题');
  assert.equal($('.dates .has').textContent, '20');
  click('search');
  input('.find', '不可能存在的词');
  assert.equal(all('.hits button').length, 0);
  input('.find', '第一问');
  click('result:7');
  assert.match($('.copy').textContent, /第一问/);
  click('exit');
  assert.equal(exits(), 1);
});

test('全库与局部关系图包含真实链接、附件、筛选、缩放和来源', async (t) => {
  const { $, all, click } = await setup(t);
  click('graph');
  assert.equal(all('.graph .nd').length, sample.length + 1);
  assert.equal(all('.graph line').length, 3);
  click('file:0');
  assert.equal(all('.dialog .ref').length, 1);
  click('close');
  click('files');
  assert.equal(all('.graph .nd').length, sample.length);
  click('filter:1');
  assert.equal(all('.graph .nd').length, 1);
  click('all');
  click('local');
  assert.equal(all('.graph .nd').length, 2);
  click('depth');
  assert.equal(all('.graph .nd').length, 3);
  const y = $('[data-node="1"]').style.top;
  click('plus');
  assert.notEqual($('[data-node="1"]').style.top, y);
  click('reset');
  assert.equal($('[data-node="1"]').style.top, y);
  $('.graph [data-node="1"]').click();
  assert.equal($('.sheet h1').textContent, '主题');
});

test('日记套用今天模板，草稿可恢复，确认实际内容后才提交，再次打开不会重复创建', async (t) => {
  const { $, click, draft, input, published, reload, flush, refreshes, window } = await setup(t);
  click('today');
  const text = $('.editor').value;
  assert.equal(text, '# 2026-02-25\n\n## 今天\n2026-02-25');
  input('.editor', text + '\n新记录');
  assert.equal(window.dispatchEvent(new window.Event('beforeunload', { cancelable: true })), false);
  await flush();
  assert.equal(window.dispatchEvent(new window.Event('beforeunload', { cancelable: true })), true);
  assert.equal(draft().path, today);
  assert.equal(published.length, 0);
  await reload();
  click('quick');
  assert.match($('.dialog').textContent, /未完成/);
  $('.dialog [data-a="resume"]').click();
  assert.match($('.editor').value, /新记录/);
  click('review');
  await tick();
  assert.match($('.final-raw').textContent, /新记录/);
  assert.equal(published.length, 0);
  click('edit-again');
  input('.editor', text + '\n修改后');
  click('review');
  await tick();
  click('publish');
  await tick();
  assert.equal(published.length, 1);
  assert.equal(refreshes(), 1);
  assert.match(published[0].raw, /修改后/);
  assert.equal(draft(), null);
  assert.equal($('.sheet h1').textContent, '2026-02-25');
  click('today');
  assert.equal($('.dialog'), null);
  assert.match($('.copy').textContent, /修改后/);
  click('day:2026-02-24');
  assert.match($('.editor').value, /2026-02-24/);
});

test('随手记在指定小节追加，编辑器插入完整链接，拒绝写入后保留草稿', async (t) => {
  const { $, click, draft, input, published, api } = await setup(t);
  click('quick');
  input('.editor', '想法 [[主题');
  click('insert:1');
  assert.equal($('.editor').value, '想法 [[30-Knowledge/主题|主题]]');
  click('review');
  await tick();
  assert.match($('.final-raw').textContent, /待整理[\s\S]+想法[\s\S]+已整理\n保留/);
  api.vaultPublish = async () => {
    throw new Error('远端版本变化');
  };
  click('publish');
  await tick();
  assert.match($('[role="alert"]').textContent, /远端版本变化/);
  assert.equal(draft().text, $('.editor').value);
  assert.equal(published.length, 0);
  click('discard');
  assert.ok(draft());
  click('discard-confirm');
  await tick();
  assert.equal(draft(), null);
});
test('编辑原始文本保留前言；本机草稿写入串行，关闭前保存最后一个版本', async (t) => {
  const { $, click, draft, input, flush, api } = await setup(t);
  click('open:0');
  $('.copy .jump').click();
  click('edit');
  const old = $('.editor').value;
  assert.equal(old, sample[1][1]);
  let release;
  const first = new Promise((resolve) => {
    release = resolve;
  });
  const original = api.vaultDraft;
  let count = 0;
  api.vaultDraft = async (d) => {
    if (!count++) await first;
    return original(d);
  };
  input('.editor', old + '\n一');
  const pending = flush();
  input('.editor', old + '\n二');
  click('close');
  release();
  await pending;
  await tick();
  assert.equal($('.dialog'), null);
  assert.equal(draft().text, old + '\n二');
  assert.equal(count, 2);
});

test('空库及故障能返回、重试并新建第一篇笔记', async (t) => {
  const { $, all, click, input, reload, api, exits } = await setup(t, []);
  assert.equal(all('.entries button').length, 8);
  click('graph');
  assert.match($('.work').textContent, /还没有笔记/);
  click('home');
  click('new');
  input('.note-title', '新笔记');
  input('.editor', '我的第一篇');
  click('review');
  await tick();
  assert.match($('.dialog').textContent, /30-Knowledge\/新笔记.md/);
  click('publish');
  await tick();
  assert.equal($('.sheet h1').textContent, '新笔记');
  const original = api.vaultOpen;
  api.vaultOpen = async () => {
    throw new Error('未连接');
  };
  await reload();
  assert.match($('[role="alert"]').textContent, /未连接/);
  click('exit');
  assert.equal(exits(), 1);
  api.vaultOpen = original;
  click('refresh');
  await tick();
  assert.equal($('.entries [data-a="list:0"] strong').textContent, '1');
});

test('草稿异常时仍可阅读，编辑、新建与追加入口暂停', async (t) => {
  const { $, click, api, reload } = await setup(t);
  const original = api.vaultOpen;
  api.vaultOpen = async () => ({ ...(await original()), locked: true });
  await reload();
  assert.match($('.saved').textContent, /暂停编辑/);
  for (const action of ['new', 'quick', 'today']) assert.equal($('[data-a="' + action + '"]').disabled, true);
  click('open:0');
  $('.copy .jump').click();
  assert.equal($('[data-a="edit"]').disabled, true);
  assert.match($('.copy').textContent, /正文/);
});
