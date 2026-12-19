import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle, setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { manuscriptCaret } from '../src/renderer/writing/markdown.js';
import { mountWriting } from '../src/renderer/writing/workspace.js';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const catalog = () => ({ projects: [], ideas: [], sources: [], works: [] });
const manuscript = (overrides = {}) => ({
  id: 'story',
  title: '稿件甲',
  projectId: null,
  updatedAt: '2026-01-01T00:00:00Z',
  body: '',
  phase: 'idea',
  version: 1,
  protectedText: [],
  turns: [],
  materials: [],
  revisions: [],
  undo: [],
  ...overrides,
});

async function fixture(t, handlers = {}) {
  const { window } = new JSDOM(html);
  const { document, NodeFilter, Node, Range } = window;
  Object.assign(globalThis, { window, document, NodeFilter, Node, Range });
  t.after(() => {
    window.close();
    for (const name of ['window', 'document', 'NodeFilter', 'Node', 'Range']) delete globalThis[name];
  });
  const $ = (selector) => document.querySelector(selector);
  $('#shelf-home').hidden = false;
  $('#writing-modal').showModal = function () {
    this.open = true;
  };
  $('#writing-modal').close = function () {
    this.open = false;
    this.dispatchEvent(new window.Event('close'));
  };
  const errors = [];
  const writing = { list: async () => catalog(), create: async (input) => manuscript(input), ...handlers };
  const api = {
    writing,
    settings: {
      companions: async () => ({
        profiles: [
          { id: 'one', name: '伙伴甲' },
          { id: 'two', name: '伙伴乙' },
        ],
        preferences: { defaultId: 'one' },
      }),
    },
  };
  const controller = await mountWriting({
    api,
    feedback: (message) => errors.push(message),
    enter: async () => {
      $('#shelf-home').hidden = true;
    },
    leave: () => {
      $('#shelf-home').hidden = false;
    },
  });
  const click = async (selector) => {
    const target = typeof selector === 'string' ? $(selector) : selector;
    assert.ok(target, String(selector));
    assert.equal(target.disabled, false, target.textContent + ' 不可点击');
    target.click();
    await settle();
  };
  const button = (selector, text) =>
    [...document.querySelectorAll(selector + ' button')].find((b) => b.textContent === text);
  const input = (selector, value) => {
    $(selector).value = value;
    $(selector).dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  return { $, click, button, input, controller, writing, errors };
}

test('062 · 停用写作时保持原书架，入口和观点动作不可用', async (t) => {
  const { $, controller } = await fixture(t, { list: async () => null });
  assert.equal($('#shelf-home').hidden, false);
  for (const id of ['start-writing', 'jump-writing', 'writing-home', 'writing-view'])
    assert.equal($('#' + id).hidden, true);
  assert.equal(controller.fromViewpoint, undefined);
});

test('062 · 首页空书架可直接写作，项目和灵感分别创建，返回项目保留分类和阅读筛选', async (t) => {
  const data = catalog();
  const calls = [];
  const { $, click, input, button } = await fixture(t, {
    list: async () => data,
    project: async (name) => ({ ...data, projects: (data.projects = [{ id: 'group', name }]) }),
    idea: async (text) => ({ ...data, ideas: (data.ideas = [{ id: 'idea', text }]) }),
    create: async (input) => {
      calls.push(input);
      return manuscript(input);
    },
    edit: async (input) => {
      const work = manuscript({ ...input, phase: 'draft', projectId: 'group', excerpt: input.body });
      data.works = [work];
      return work;
    },
    get: async () => data.works[0],
  });
  assert.equal($('#start-writing').hidden, false);
  await click('#start-writing');
  assert.equal($('#shelf-home').hidden, true);
  assert.ok($('#writing-question'));
  await click('#writing-back');
  assert.deepEqual(calls, []);
  await click('[data-writing-tab="2"]');
  await click('#writing-home .primary');
  input('#writing-modal input', '系列甲');
  await click('#writing-modal .primary');
  await click('.writing-card');
  $('#home-scroll').scrollTop = 615;
  await click('#writing-home .primary');
  await click('#writing-edit');
  input('#writing-title', '第一篇');
  input('#writing-body', '写出 **第一段**');
  await click('#writing-save');
  assert.equal(calls[0].projectId, 'group');
  assert.equal($('#writing-prose strong').textContent, '第一段');
  await click('#writing-back');
  assert.equal($('#home-scroll').scrollTop, 615);
  assert.equal($('[data-writing-tab="2"]').getAttribute('aria-pressed'), 'true');
  assert.equal($('[data-filter="all"]').getAttribute('aria-pressed'), 'true');
  assert.match($('.writing-item').textContent, /第一篇.*初稿/);
  await click('.writing-item');
  assert.equal($('#writing-chat').hidden, true);
  await click('#writing-back');
  await click('[data-writing-tab="3"]');
  await click('#writing-home .primary');
  input('#writing-modal textarea', '随手记一句');
  await click('#writing-modal .primary');
  await click('.writing-card');
  assert.equal($('#writing-question').value, '随手记一句');
  assert.equal(calls.length, 1);
  await click('#writing-back');
  assert.ok(button('#writing-home', '＋ 记录灵感'));
});

test('062/064 · 编辑自动保存排队、过期写入阻止退出并保留副本，完成后使用新版本', async (t) => {
  const calls = [];
  const slow = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { $, click, input, button } = await fixture(t, {
    edit: async (data) => {
      calls.push(data);
      if (calls.length === 1) {
        started.resolve();
        await slow.promise;
      }
      if (calls.length === 2) throw Error('稿件已有新版');
      return manuscript({ ...data, version: data.version + 1, phase: 'editing' });
    },
  });
  await click('#start-writing');
  await click('#writing-edit');
  input('#writing-body', '开头');
  await started.promise;
  assert.equal(calls[0].checkpoint, false);
  input('#writing-body', '开头第二句');
  await click('#writing-back');
  assert.equal(calls.length, 1);
  slow.resolve();
  await settle();
  assert.equal(calls[1].version, 2);
  assert.equal(calls[1].body, '开头第二句');
  assert.equal(calls[1].checkpoint, true);
  assert.equal($('#writing-body').value, '开头第二句');
  assert.match($('#writing-status').textContent, /已有新版/);
  assert.equal(window.dispatchEvent(new window.Event('beforeunload', { cancelable: true })), false);
  await click(button('#writing-paper', '放弃未保存的修改'));
  await click(button('#writing-modal', '继续编辑'));
  await click('#writing-save');
  assert.equal($('#writing-prose').textContent.trim(), '开头第二句');
  assert.equal(window.dispatchEvent(new window.Event('beforeunload', { cancelable: true })), true);
  await delay(480);
  assert.equal(calls.length, 3);
});

test('063/065 · 观点仅预填，多轮发问、切换伙伴、停止、显式重试和起稿', async (t) => {
  const calls = [];
  const work = manuscript();
  const pending = Promise.withResolvers();
  const { $, click, input, button, controller } = await fixture(t, {
    startFromViewpoint: async (id) => ({ title: '标题', text: '观点 ' + id }),
    create: async (data) => {
      calls.push(data);
      return structuredClone(work);
    },
    ask: async (input, update) => {
      calls.push(input);
      const turn = {
        ...input,
        id: 'turn' + calls.length,
        name: '伙伴',
        state: 'complete',
        reply: '**澄清**',
      };
      if (work.turns.length === 0) {
        update({ name: '伙伴', state: 'streaming', reply: '部分文字' });
        await pending.promise;
        Object.assign(turn, { state: 'cancelled', reply: '部分文字' });
      }
      if (input.action === 'draft') Object.assign(work, { body: '完整初稿', phase: 'draft', version: 2 });
      work.turns.push(turn);
      return structuredClone(work);
    },
    cancel: async (id) => {
      assert.equal(id, 'story');
      pending.resolve();
    },
  });
  await controller.fromViewpoint('已关闭', () => false);
  assert.equal($('#writing-view').hidden, true);
  await controller.fromViewpoint('甲', () => true);
  assert.equal($('#writing-question').value, '观点 甲');
  assert.deepEqual(calls, []);
  input('#writing-question', '我的观点');
  $('#writing-question').dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true }),
  );
  assert.deepEqual(calls, []);
  await click('#writing-send');
  assert.equal(calls[0].idea, '我的观点');
  assert.equal(calls[1].action, 'discuss');
  assert.match($('#writing-chat').textContent, /部分文字/);
  assert.equal($('#writing-back').disabled, true);
  await click('#writing-stop');
  assert.match($('#writing-chat').textContent, /部分文字.*已停止/);
  assert.equal(calls.length, 2);
  await click(button('#writing-chat', '重试'));
  assert.equal(calls[2].retryOf, 'turn2');
  assert.equal($('.discussion-reply strong').textContent, '澄清');
  $('#writing-partner').value = 'two';
  input('#writing-question', '设定在秋天');
  await click('#writing-send');
  assert.equal(calls[3].partnerId, 'two');
  await click('#writing-draft');
  assert.equal(calls[4].action, 'draft');
  assert.equal(calls[4].partnerId, 'two');
  assert.equal($('#writing-chat').hidden, true);
  assert.equal($('#writing-prose').textContent.trim(), '完整初稿');
});

test('064/065 · 选中连续原文只先提建议，核对材料再生成，采纳后可撤销', async (t) => {
  const calls = [];
  const work = manuscript({
    body: '雨落在河面。',
    phase: 'draft',
    materials: [{ id: 'm', source: 'shelf', text: '一条摘录', title: '书名', approved: false }],
  });
  const { $, click, button } = await fixture(t, {
    list: async () => ({ ...catalog(), works: [work], sources: ['shelf'] }),
    get: async () => structuredClone(work),
    change: async ({ op, key }) => {
      calls.push([op, key]);
      if (op === 'approve') work.materials[0].approved = true;
      if (op === 'apply') Object.assign(work, { version: 2, undo: [1], body: '雪落在河面。' });
      if (op === 'undo') Object.assign(work, { version: 3, undo: [], body: '雨落在河面。' });
      return structuredClone(work);
    },
    ask: async (request) => {
      calls.push(request);
      work.turns.push({ ...request, id: 't', state: 'complete', name: '伙伴', reply: '雪' });
      return structuredClone(work);
    },
  });
  await click('.writing-item');
  const range = document.createRange();
  const text = $('#writing-prose p').firstChild;
  range.setStart(text, 0);
  range.setEnd(text, 1);
  range.getBoundingClientRect = () => ({ left: 14, width: 50, top: 44, bottom: 78 });
  window.getSelection().addRange(range);
  document.dispatchEvent(new window.Event('selectionchange'));
  assert.equal($('#writing-selection').hidden, false);
  await click(button('#writing-selection', '建议改写'));
  await click('#writing-send');
  assert.equal(calls.length, 0);
  assert.match($('#writing-modal').textContent, /一条摘录/);
  await click('#writing-modal input');
  await click('#writing-modal .primary');
  assert.deepEqual(calls[0], ['approve', 'm']);
  assert.equal(calls[1].action, 'suggest');
  assert.equal(calls[1].selection.text, '雨');
  assert.equal($('#writing-prose').textContent.trim(), '雨落在河面。');
  await click(button('#writing-chat', '采纳修改'));
  assert.equal($('#writing-prose').textContent.trim(), '雪落在河面。');
  await click('#writing-undo');
  assert.equal($('#writing-prose').textContent.trim(), '雨落在河面。');
  await click('#writing-discuss');
  assert.equal(button('#writing-chat', '采纳修改'), undefined);
});

test('066 · 定稿与发布分开，逐次确认全文和两个目标，取消和失败不可冒充成功', async (t) => {
  const calls = [];
  const work = manuscript({ body: '只有正文', phase: 'draft' });
  const { $, click, button } = await fixture(t, {
    list: async () => ({ ...catalog(), works: [work] }),
    get: async () => work,
    change: async ({ op }) => ({ ...work, phase: op === 'finalize' ? 'final' : 'editing' }),
    preview: async () => {
      calls.push('preview');
      return {
        token: 'token' + calls.length,
        path: '正文.md',
        historyPath: '历史版本/v001.md',
        content: '# 稿件甲\n\n只有正文',
        edition: 1,
      };
    },
    cancelPreview: async (token) => calls.push('cancel ' + token),
    publish: async (token) => {
      calls.push('publish ' + token);
      if (calls.length === 4) throw Error('远端冲突');
      return { ...work, phase: 'published' };
    },
  });
  await click('.writing-item');
  await click('#writing-finalize');
  assert.equal($('#writing-edit'), null);
  assert.deepEqual(calls, []);
  await click('#writing-publish');
  assert.equal($('.writing-preview').textContent, '# 稿件甲\n\n只有正文');
  assert.match($('#writing-modal').textContent, /正文\.md.*历史版本\/v001\.md/);
  await click(button('#writing-modal', '取消'));
  assert.deepEqual(calls, ['preview', 'cancel token1']);
  await click('#writing-publish');
  await click('#writing-modal .primary');
  assert.match($('#writing-status').textContent, /远端冲突/);
  assert.equal($('#writing-context .writing-phase').textContent, '已定稿');
  await click('#writing-publish');
  await click('#writing-modal .primary');
  assert.equal(calls.at(-1), 'publish token5');
  assert.equal($('#writing-context .writing-phase').textContent, '已发布');
  await click('#writing-revise');
  assert.ok($('#writing-edit'));
});

test('064 · 跨段选文与保护中的选文禁用直接改写，历史版本可以另存为新作', async (t) => {
  const revision = {
    version: 1,
    title: '旧作',
    phase: 'draft',
    createdAt: '2026-01-01T00:00:00Z',
    body: '前文',
  };
  const work = manuscript({
    version: 2,
    phase: 'editing',
    body: '昨日。\n\n今日。',
    protectedText: ['昨日'],
    revisions: [revision],
  });
  const calls = [];
  const { $, click, button } = await fixture(t, {
    list: async () => ({ ...catalog(), works: [work] }),
    get: async () => structuredClone(work),
    change: async (request) => {
      calls.push(request);
      return manuscript({ ...revision, id: 'fork', title: '旧作 · 另一稿' });
    },
  });
  await click('.writing-item');
  const [a, b] = document.querySelectorAll('#writing-prose p');
  function select(end) {
    const range = document.createRange();
    range.setStart(a.firstChild, 0);
    range.setEnd(end.firstChild, 2);
    range.getBoundingClientRect = () => ({ left: 10, width: 40, top: 80, bottom: 120 });
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    document.dispatchEvent(new window.Event('selectionchange'));
  }
  select(a);
  assert.equal(button('#writing-selection', '直接改写').disabled, true);
  select(b);
  assert.equal(button('#writing-selection', '直接改写').disabled, true);
  assert.equal(button('#writing-selection', '建议改写').disabled, false);
  await click(button('#writing-selection', '建议改写'));
  assert.equal(button('.writing-compose', '直接改写').disabled, true);
  await click('#writing-versions');
  assert.equal($('.writing-preview').textContent, '前文');
  await click(button('#writing-modal', '另存为新作'));
  assert.deepEqual(calls, [{ id: 'story', version: 2, op: 'branch', key: '1' }]);
  assert.match($('#writing-context').textContent, /另一稿/);
  assert.equal($('#writing-prose').textContent.trim(), '前文');
});

test('074 · 编辑光标从预览文本位置映射回 Markdown，无法逐字映射时落到段首', async (t) => {
  const work = manuscript({
    body: '## 小节\n\n🌲风从**北边**来。\n\n再看[文字](https://example.org)。',
    phase: 'draft',
  });
  const { $, click } = await fixture(t, {
    list: async () => ({ ...catalog(), works: [work] }),
    get: async () => work,
  });
  await click('.writing-item');
  const prose = $('#writing-prose');
  assert.equal(manuscriptCaret(prose, -1), 0);
  assert.equal(manuscriptCaret(prose, prose.textContent.indexOf('边')), work.body.indexOf('边'));
  assert.equal(manuscriptCaret(prose, prose.textContent.indexOf('字')), work.body.indexOf('再看'));
});

test('074 · 跨标记选文可以在重排后对照，保持仅供讨论的源码范围', async (t) => {
  const work = manuscript({ body: '开头。\n\n风从**北边**来。', phase: 'draft' });
  const calls = [];
  const { $, click, button, input } = await fixture(t, {
    list: async () => ({ ...catalog(), works: [work] }),
    get: async () => structuredClone(work),
    ask: async (request) => {
      calls.push(request);
      return structuredClone(work);
    },
  });
  const highlights = new Map();
  window.CSS = { highlights };
  window.Highlight = class extends Set {
    constructor(...ranges) {
      super(ranges);
    }
  };
  await click('.writing-item');
  const paragraph = $('#writing-prose p:last-child');
  const range = document.createRange();
  range.setStart(paragraph.firstChild, 1);
  range.setEnd(paragraph.querySelector('strong').firstChild, 2);
  range.getBoundingClientRect = () => ({ left: 18, width: 64, top: 72, bottom: 104 });
  paragraph.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
  window.getSelection().addRange(range);
  document.dispatchEvent(new window.Event('selectionchange'));
  assert.equal($('#writing-selection').hidden, true);
  window.dispatchEvent(new window.MouseEvent('pointerup'));
  assert.equal($('#writing-selection').hidden, false);
  await click(button('#writing-selection', '划线讨论'));
  const current = () => [...highlights.get('writing-current')][0];
  assert.equal(current().toString(), '从北边');
  assert.equal(current().startContainer.parentElement, $('#writing-prose p:last-child'));
  assert.equal(button('.writing-compose', '直接改写').disabled, true);
  input('#writing-question', '这个方向合适吗？');
  await click('#writing-send');
  assert.deepEqual(calls[0].selection, {
    text: '从北边',
    exact: false,
    start: work.body.indexOf('风'),
    end: work.body.length,
  });
  assert.equal(current().toString(), '从北边');
  await click('#writing-discuss');
  assert.equal(highlights.has('writing-current'), false);
});

test('074 · 作品分别记住预览位置，讨论临时位置和编辑器不覆盖原位', async (t) => {
  const works = ['甲', '乙'].map((id) =>
    manuscript({ id, body: '作品' + id + '\n\n|列|\n|---|\n|表格内容|', phase: 'draft' }),
  );
  const { $, click } = await fixture(t, {
    list: async () => ({ ...catalog(), works }),
    get: async (id) => works.find((item) => item.id === id),
    edit: async (data) => manuscript({ ...data, phase: 'editing' }),
  });
  const paper = $('#writing-paper');
  await click('[data-writing-id="甲"]');
  paper.scrollTop = 120;
  $('#writing-prose table').scrollTop = 600;
  await click('#writing-discuss');
  assert.equal($('#writing-prose table').scrollTop, 600);
  paper.scrollTop = 300;
  $('#writing-prose table').scrollTop = 150;
  await click('#writing-discuss');
  assert.equal(paper.scrollTop, 120);
  assert.equal($('#writing-prose table').scrollTop, 600);
  await click('#writing-edit');
  assert.equal($('#writing-prose'), null);
  assert.equal(document.activeElement, $('#writing-body'));
  await click('#writing-save');
  assert.equal(paper.scrollTop, 120);
  await click('#writing-back');
  await click('[data-writing-id="乙"]');
  assert.equal(paper.scrollTop, 0);
  assert.equal($('#writing-prose table').scrollTop, 0);
  paper.scrollTop = 60;
  await click('#writing-back');
  await click('[data-writing-id="甲"]');
  assert.equal(paper.scrollTop, 120);
});

test('065 · 取材默认全关，主动选择权限后才保存，取消生成不授权也不调用模型', async (t) => {
  const calls = [];
  const work = manuscript({
    idea: '念头',
    materials: [{ id: 'm', source: 'work', title: '个人笔记', text: '内容只作核对', approved: false }],
  });
  const data = { ...catalog(), works: [work] };
  const { $, click, button } = await fixture(t, {
    list: async () => data,
    get: async () => work,
    sources: async (sources) => {
      calls.push(sources);
      return { ...data, sources };
    },
    ask: async () => calls.push('ask'),
    change: async () => calls.push('change'),
  });
  await click('.writing-item');
  await click('#writing-materials');
  const checks = [...document.querySelectorAll('#writing-modal .writing-grid input')];
  assert.equal(checks.length, 6);
  assert.ok(checks.every((box) => !box.checked));
  await click(checks[1]);
  assert.deepEqual(calls, []);
  await click('#writing-modal .primary');
  assert.deepEqual(calls, [['work']]);
  await click('#writing-draft');
  assert.equal($('#writing-modal input').checked, false);
  await click('#writing-modal input');
  await click(button('#writing-modal', '取消'));
  assert.deepEqual(calls, [['work']]);
});

test('065 · 思想回顾中的提炼观点只在点击后按 ID 带入，不读取原文或自动发送', async (t) => {
  const calls = [];
  const { controller, $, click, button } = await fixture(t, {
    startFromViewpoint: async (id) => {
      calls.push(id);
      return { title: '简报', text: '提炼后的观点' };
    },
    create: () => calls.push('create'),
    ask: () => calls.push('ask'),
  });
  const dialog = $('#reflection-dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
    dialog.dispatchEvent(new window.Event('close'));
  };
  const { createReflectionPanel } = await import('../src/renderer/reflection-panel.js');
  const api = {
    settings: {
      companions: async () => ({
        profiles: [{ id: 'one', name: '伙伴' }],
        preferences: { defaultId: 'one' },
      }),
    },
    reflection: { snapshot: async () => ({ questions: [], marks: [], reviews: [] }) },
    sync: {
      viewpoints: async () => [
        { id: 'exact', documentTitle: '书', title: '观点', markdown: '显示的观点', status: 'failed' },
      ],
    },
  };
  createReflectionPanel(api, { writing: controller, openSource: () => calls.push('source') });
  await click('#open-reflection');
  await click('#reflection-nav [data-view="viewpoints"]');
  assert.deepEqual(calls, []);
  await click(button('#viewpoints-list', '围绕观点写作'));
  assert.equal(dialog.open, false);
  assert.deepEqual(calls, ['exact']);
  assert.equal($('#writing-question').value, '提炼后的观点');
  assert.equal($('#writing-view').hidden, false);
});
