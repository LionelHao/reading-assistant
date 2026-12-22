import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createWritingPublication } from '../src/main/application/writing-publication.ts';
import { createWritingService } from '../src/main/application/writing-service.ts';
import { checkWorkspaceRequest } from '../src/main/application/workspace.ts';
import { workspaceActions } from '../src/main/bootstrap/workspace.js';
import { openWritingDatabase } from '../src/main/infrastructure/writing-database.ts';
import { workspaceAPI } from '../src/renderer/mobile/api.js';
import { openWriting } from '../src/renderer/mobile/writing.js';

const page = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const templates = page.match(/<template[\s\S]*?<\/template>/gu).join('\n');
const viewpoint = { id: 'e'.repeat(64), title: '<img src=x>笔记', documentTitle: '散文集' };

async function fixture(
  t,
  { start = false, fail = false, body, streaming = false, partial = '半段文字' } = {},
) {
  const folder = mkdtempSync(join(tmpdir(), 'mobile-writing-'));
  const store = openWritingDatabase(join(folder, 'writing.sqlite3'));
  const commits = [];
  const models = [];
  const publication = createWritingPublication({
    read: store.read,
    load: store.load,
    save: store.persist,
    published: store.published,
    publisher: {
      async publishWriting({ beforeCommit, content }) {
        beforeCommit();
        commits.push(content);
        return { oid: 'a'.repeat(40), commit: 'b'.repeat(40) };
      },
    },
  });
  const writing = createWritingService({
    store,
    publication,
    partner: () => ({ name: '伙伴', version: 1, soul: '合成伙伴' }),
    viewpoint: (id) => (id === viewpoint.id ? { title: viewpoint.title, text: '一个想法' } : undefined),
    current: async () => [],
    async generate({ action, question, selection, onText, signal }) {
      models.push({ action, question, selection });
      if (streaming) {
        await onText(partial);
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      }
      return { text: action === 'draft' ? '初稿。' : '晨光', truncated: false };
    },
  });
  if (body) {
    const { id, version } = writing.create({});
    writing.edit({ id, version, title: '篇名', body, checkpoint: true });
  }
  const run = workspaceActions({
    writing,
    companionSettings: {
      status: () => ({
        profiles: [{ id: 'test', name: '伙伴' }],
        preferences: { defaultId: 'test' },
      }),
    },
    sync: { viewpoints: () => [{ ...viewpoint, markdown: '不应预读' }] },
  });
  const session = randomUUID();
  const requests = [];
  const api = workspaceAPI(async (method, ...args) => {
    requests.push(method);
    if (fail) {
      fail = false;
      throw Error('连接已中断');
    }
    const wire = JSON.stringify({ method, args, session, requestId: randomUUID() });
    const request = checkWorkspaceRequest(JSON.parse(wire));
    const answer = await run(session, request, new AbortController().signal);
    if (answer.message) throw Error(answer.message);
    return JSON.parse(JSON.stringify(answer.value));
  });

  const { window } = new JSDOM(templates + '<div id="mobile-root"></div>');
  const { document, NodeFilter } = window;
  Object.assign(globalThis, { window, document, NodeFilter });
  t.after(() => {
    window.close();
    for (const key of ['window', 'document', 'NodeFilter']) delete globalThis[key];
    writing.close();
    rmSync(folder, { recursive: true, force: true });
  });
  Object.assign(window.HTMLDialogElement.prototype, {
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
      this.dispatchEvent(new window.Event('close'));
    },
  });
  const events = [];
  const $ = (s) => document.querySelector(s);
  async function click(s) {
    const node = typeof s === 'string' ? $(s) : s;
    assert.ok(node && !node.disabled && !node.closest('[hidden]'), String(s));
    node.click();
    await settle();
  }
  function input(s, value) {
    $(s).value = value;
    $(s).dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  await openWriting(
    api,
    () => events.push('exit'),
    (message) => events.push(message),
    start,
  );
  await settle();
  return { $, click, input, writing, models, requests, commits, events, run };
}

test('091 AC-3 · 连接失败仍能返回。手动重连可从空书架开始，未发输入先确认', async (t) => {
  const { $, click, input, writing, events, requests } = await fixture(t, { start: true, fail: true });
  assert.match($('#writing-connection').textContent, /连接已中断/u);
  assert.deepEqual(requests, ['writing:list']);
  await click('#writing-library .ui-icon-retry');
  assert.equal($('#writing-library').hidden, true);
  input('#writing-question', '留下这句话');
  await click('#writing-back');
  assert.match($('#writing-modal').textContent, /未发送/u);
  await click('#writing-modal button');
  assert.equal($('#writing-question').value, '留下这句话');
  await click('#writing-back');
  await click('#writing-modal .primary');
  await click('#writing-exit');
  assert.deepEqual(events, ['exit']);
  assert.deepEqual(writing.list().works, []);
});

test('092 AC-5 · 创作分类单个菜单保留焦点，项目与灵感仍使用各自的新建操作', async (t) => {
  const { $, click, input, requests, models } = await fixture(t, { body: '在桥边' });
  const picker = () => $('.shelf-filters select');
  assert.equal(picker().getAttribute('aria-label'), '创作分类');
  assert.equal(picker().options.length, 4);
  assert.equal($('[data-writing-tab]:not([hidden])'), null);
  assert.equal($('#writing-home').classList.contains('has-project-works'), false);
  async function choose(value) {
    picker().value = value;
    picker().dispatchEvent(new window.Event('change', { bubbles: true }));
    await settle();
    assert.equal(picker().value, value);
    assert.equal(document.activeElement, picker());
  }
  await choose('2');
  await click('#writing-home .primary');
  input('#writing-modal input', '旅行随笔');
  await click('#writing-modal .primary');
  assert.match($('.writing-grid').textContent, /旅行随笔/u);
  await click('.writing-card');
  assert.equal(picker().value, '2');
  assert.match($('#writing-home .primary').textContent, /项目文章/u);
  await click('#writing-home .primary');
  await click('#writing-edit');
  input('#writing-body', '从夜色里出发');
  await click('#writing-save');
  await click('#writing-back');
  assert.equal($('#writing-home').classList.contains('has-project-works'), true);
  await choose('0');
  assert.equal(document.querySelectorAll('.writing-item').length, 2);
  assert.match($('.writing-list').textContent, /旅行随笔/u);
  await choose('3');
  await click('#writing-home .primary');
  input('#writing-modal textarea', '山里的雨');
  await click('#writing-modal .primary');
  assert.match($('.writing-grid').textContent, /山里的雨/u);
  await choose('1');
  await click('.writing-item');
  await click('#writing-back');
  assert.equal(picker().value, '1');
  assert.deepEqual(
    requests.filter((key) => key === 'writing:project' || key === 'writing:idea'),
    ['writing:project', 'writing:idea'],
  );
  assert.deepEqual(models, []);
});

test('091 AC-3 · 选择观点才预填，起稿、定稿、预览及确认使用同一篇 Mac 作品', async (t) => {
  const { $, click, writing, commits, models, requests } = await fixture(t);
  assert.deepEqual(requests, ['writing:list']);
  await click('#writing-viewpoints');
  assert.deepEqual(requests, ['writing:list', 'sync:viewpoints']);
  assert.equal($('#writing-modal img'), null);
  assert.doesNotMatch($('#writing-modal').textContent, /不应预读/u);
  await click('.writing-viewpoints button');
  await click('#writing-modal .primary');
  assert.equal($('#writing-question').value, '一个想法');
  assert.deepEqual(models, []);
  await click('#writing-draft');
  assert.equal(models.length, 1);
  assert.equal(models[0].action, 'draft');
  const [{ id }] = writing.list().works;
  assert.equal(writing.get(id).body, '初稿。');
  await click('#writing-finalize');
  await click('#writing-publish');
  const preview = $('.writing-preview').textContent;
  assert.match(preview, /初稿。/u);
  await click('#writing-modal button');
  assert.deepEqual(commits, []);
  await click('#writing-publish');
  await click('#writing-modal .primary');
  assert.deepEqual(commits, [preview]);
  assert.equal(writing.get(id).phase, 'published');
});

test('091 AC-3 · 另一台设备已改稿时，过期保存不能覆盖，保留编辑器中的输入', async (t) => {
  const { $, click, input, writing, events } = await fixture(t, { body: '旧版' });
  await click('.writing-item');
  await click('#writing-edit');
  input('#writing-body', '手机改稿');
  const [{ id, version, title }] = writing.list().works;
  writing.edit({ id, version, title, body: '平板改稿', checkpoint: true });
  await click('#writing-back');
  assert.equal($('#writing-body').value, '手机改稿');
  assert.match($('#writing-status').textContent, /新版/u);
  assert.equal(writing.get(id).body, '平板改稿');
  assert.deepEqual(events, []);
  await click('.writing-editor button');
  await click('#writing-modal .primary');
  await click('.writing-item');
  assert.equal($('#writing-prose').textContent.trim(), '平板改稿');
});

test('091 AC-3 · 划选提出建议，触摸布局切换保存输入，采纳前正文不变', async (t) => {
  const { $, click, input, writing, models } = await fixture(t, { body: '夕阳照亮书架。' });
  window.innerWidth = 390;
  await click('.writing-item');
  const range = document.createRange();
  const text = $('#writing-prose p').firstChild;
  range.setStart(text, 0);
  range.setEnd(text, 2);
  range.getBoundingClientRect = () => ({ left: 24, width: 40, top: 30, bottom: 50 });
  window.getSelection().addRange(range);
  document.dispatchEvent(new window.Event('selectionchange'));
  await click('#writing-selection button:nth-child(2)');
  assert.equal($('.discussion-size').getAttribute('aria-expanded'), 'true');
  input('#writing-question', '换个时段');
  await click('.discussion-size');
  assert.equal($('#writing-question').value, '换个时段');
  await click('#writing-send');
  assert.deepEqual(models, [{ action: 'suggest', question: '换个时段', selection: '夕阳' }]);
  const [{ id }] = writing.list().works;
  assert.equal(writing.get(id).body, '夕阳照亮书架。');
  await click('.writing-turn .primary');
  assert.equal(writing.get(id).body, '晨光照亮书架。');
  await click('#writing-undo');
  assert.equal(writing.get(id).body, '夕阳照亮书架。');
});

test('091 AC-3 · 查询进度繁忙只退避读取，终态后不再查，不重复生成', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = { id: randomUUID(), question: '写一段' };
  const partial = { state: 'streaming', reply: '半段', name: '伙伴' };
  const done = Promise.withResolvers();
  const updates = [];
  const calls = [];
  let reads = 0;
  const { writing } = workspaceAPI(async (method, value) => {
    calls.push([method, value]);
    if (method === 'writing:ask') return done.promise;
    if (++reads === 1) throw Error('繁忙');
    return reads === 2 ? partial : null;
  });
  const job = writing.ask(input, (update) => updates.push(update));
  await assert.rejects(writing.ask(input), /正在生成/u);
  t.mock.timers.tick(2499);
  assert.deepEqual(calls, [['writing:ask', input]]);
  t.mock.timers.tick(1);
  await settle();
  t.mock.timers.tick(4999);
  assert.equal(reads, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(updates, [partial]);
  t.mock.timers.tick(2500);
  await settle();
  assert.equal(reads, 3);
  assert.deepEqual(updates, [partial]);
  done.resolve({ reply: '整段' });
  assert.deepEqual(await job, { reply: '整段' });
  t.mock.timers.tick(10000);
  await settle();
  assert.deepEqual(calls, [
    ['writing:ask', input],
    ['writing:progress', input.id],
    ['writing:progress', input.id],
    ['writing:progress', input.id],
  ]);
});

test('091 AC-3 · 进度读取不并发，取消时丢弃迟到片段，原生成失败后也停止轮询', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = { id: randomUUID() };
  const stop = Promise.withResolvers();
  const partial = Promise.withResolvers();
  const updates = [];
  const calls = [];
  const { writing } = workspaceAPI(async (method, value) => {
    calls.push([method, value]);
    if (method === 'writing:ask') return stop.promise;
    if (method === 'writing:progress') return partial.promise;
  });
  const job = writing.ask(input, (update) => updates.push(update));
  t.mock.timers.tick(2500);
  await settle();
  t.mock.timers.tick(20000);
  await writing.cancel(input.id);
  partial.resolve({ state: 'streaming', reply: '迟到片段', name: '伙伴' });
  await settle();
  t.mock.timers.tick(20000);
  stop.reject(Error('连接中断'));
  await assert.rejects(job, /连接中断/u);
  t.mock.timers.tick(20000);
  await settle();
  assert.deepEqual(updates, []);
  assert.deepEqual(calls, [
    ['writing:ask', input],
    ['writing:progress', input.id],
    ['writing:cancel', input.id],
  ]);
});

test('091 AC-3 · 仅发起页面可见落盘片段，主动停止保留未完成回复', async (t) => {
  const { $, click, input, writing, models, requests, run } = await fixture(t, {
    start: true,
    streaming: true,
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  input('#writing-question', '试写两句');
  await click('#writing-draft');
  const [{ id }] = writing.list().works;
  assert.equal(writing.get(id).turns[0].reply, '半段文字');
  assert.doesNotMatch($('#writing-messages').textContent, /半段文字/u);
  const foreign = await run(randomUUID(), { method: 'writing:progress', args: [id] });
  assert.deepEqual(foreign, { value: null });
  t.mock.timers.tick(2500);
  await settle();
  assert.match($('#writing-messages').textContent, /半段文字/u);
  await click('#writing-stop');
  t.mock.timers.tick(5000);
  await settle();
  const work = writing.get(id);
  assert.equal(work.body, '');
  assert.equal(work.turns[0].state, 'cancelled');
  assert.equal(work.turns[0].reply, '半段文字');
  assert.equal(requests.filter((name) => name === 'writing:progress').length, 1);
  assert.equal(models.length, 1);
});

test('098 AC-3 · 移动写作讨论在接收和停止后排版，保留原始片段', async (t) => {
  const partial =
    '## 回信\n\n1. **第一句**\n2. `[1]`\n\n**提醒：**引用**《论语》**时，保留 `**示例：**原文`。\n\n![图示](https://example.invalid/p) **未完';
  const { $, click, input, writing } = await fixture(t, { start: true, streaming: true, partial });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  input('#writing-question', '怎样写好**开头**？');
  await click('#writing-send');
  t.mock.timers.tick(2500);
  await settle();
  function checkReply() {
    const reply = $('#writing-messages .writing-turn:not([hidden]) .discussion-reply');
    assert.equal(reply.querySelector('h2').textContent, '回信');
    assert.equal(reply.querySelector('ol li strong').textContent, '第一句');
    assert.equal(reply.querySelector('code').textContent, '[1]');
    assert.equal(reply.querySelector('img'), null);
    assert.deepEqual(
      [...reply.querySelectorAll('strong')].map((node) => node.textContent),
      ['第一句', '提醒：', '《论语》'],
    );
    assert.match(reply.textContent, /保留 \*\*示例：\*\*原文/u);
    assert.match(reply.textContent, /图示 \*\*未完/u);
    assert.equal($('#writing-messages .writing-author').textContent, '怎样写好**开头**？');
  }
  checkReply();
  await click('#writing-stop');
  t.mock.timers.tick(5000);
  await settle();
  checkReply();
  const [{ id }] = writing.list().works;
  assert.equal(writing.get(id).turns[0].state, 'cancelled');
  assert.equal(writing.get(id).turns[0].reply, partial);
});

test('091 AC-3 · 移动端合并输入间隔内的修改，完成编辑立即保存最后一句', async (t) => {
  const { click, input, writing, requests } = await fixture(t, { start: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await click('#writing-edit');
  input('#writing-body', '第一句');
  t.mock.timers.tick(800);
  input('#writing-body', '第一句，第二句');
  t.mock.timers.tick(800);
  await settle();
  assert.equal(writing.list().works.length, 0);
  t.mock.timers.tick(200);
  await settle();
  const [{ id }] = writing.list().works;
  assert.equal(writing.get(id).body, '第一句，第二句');
  input('#writing-body', '第一句，第二句，第三句。');
  await click('#writing-save');
  assert.equal(writing.get(id).body, '第一句，第二句，第三句。');
  t.mock.timers.tick(2000);
  await settle();
  assert.equal(requests.filter((name) => name === 'writing:edit').length, 2);
});
