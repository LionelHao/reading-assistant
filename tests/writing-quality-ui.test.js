import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createDiscussionQuality } from '../src/main/application/discussion-quality.ts';
import { replyRounds } from '../src/main/domain/discussion-quality.ts';
import { createDiscussionQualityPanel } from '../src/renderer/discussion-quality.js';
import { mountWriting } from '../src/renderer/writing/workspace.js';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const uuid = () => crypto.randomUUID();
const turn = (extra = {}) => ({
  id: uuid(),
  action: 'discuss',
  name: '写作伙伴',
  partnerId: 'partner',
  question: '私密问题',
  reply: '私密回复',
  version: 1,
  state: 'complete',
  ...extra,
});
const manuscript = (turns, body = '') => ({
  id: uuid(),
  title: '私密题目',
  updatedAt: '2026-01-01T00:00:00Z',
  phase: body ? 'draft' : 'idea',
  body,
  version: 1,
  turns,
  revisions: [],
  protectedText: [],
  materials: [],
});

async function fixture(t, ...works) {
  const { window } = new JSDOM(html);
  const { document, NodeFilter, Node, Range } = window;
  Object.assign(globalThis, { window, document, NodeFilter, Node, Range });
  t.after(() => {
    window.close();
    for (const name of ['window', 'document', 'NodeFilter', 'Node', 'Range']) delete globalThis[name];
  });
  window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new window.Event('close'));
  };
  const $ = (selector) => document.querySelector(selector);
  const all = (selector) => [...document.querySelectorAll(selector)];
  const click = async (selector) => {
    const node = $(selector);
    assert.ok(node && !node.disabled && !node.closest('[hidden]'), selector);
    node.click();
    await settle();
  };
  const input = (selector, text) => {
    $(selector).value = text;
    $(selector).dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const get = (id) => works.find((work) => work.id === id);
  const notes = new Map();
  const service = createDiscussionQuality(
    {
      withSession() {
        assert.fail('写作标注不读取阅读记录');
      },
    },
    {
      read: async (key) => structuredClone(notes.get(key)),
      write: async (record) => notes.set(record.session, structuredClone(record)),
    },
    (id) => replyRounds(get(id).turns),
  );
  const reads = [],
    changes = [],
    asks = [];
  const quality = {
    read(owner) {
      reads.push(owner);
      return service.read(owner);
    },
    change(owner, command) {
      changes.push({ owner, command });
      return service.change(owner, command);
    },
  };
  const writing = {
    list: async () => ({ projects: [], ideas: [], sources: [], works }),
    get: async (id) => structuredClone(get(id)),
    create: async () => {
      const work = manuscript([]);
      works.push(work);
      return structuredClone(work);
    },
    ask: async (request) => {
      asks.push(request);
      const work = get(request.id);
      work.turns.push(turn({ question: request.question }));
      return structuredClone(work);
    },
  };
  $('#shelf-home').hidden = false;
  window.readingAssistant = {
    quality,
    writing,
    settings: {
      companions: async () => ({
        profiles: [{ id: 'partner', name: '写作伙伴' }],
        preferences: { defaultId: 'partner' },
      }),
    },
  };
  await mountWriting({
    api: window.readingAssistant,
    feedback: assert.fail,
    enter: () => {
      $('#shelf-home').hidden = true;
    },
    leave: () => {
      $('#shelf-home').hidden = false;
    },
  });
  const open = (work) => click('[data-writing-id="' + work.id + '"]');
  return { $, all, click, input, open, quality, writing, works, reads, changes, asks };
}

test('067 · 新作等到首条回复再标注，续聊保留模式和原评价范围，主动保存才更新', async (t) => {
  const { $, all, click, input, works, writing, reads, changes, asks } = await fixture(t);
  await click('#start-writing');
  const mode = $('#writing-quality-mode');
  assert.equal(mode.closest('[hidden]'), null);
  assert.ok(mode.disabled);
  assert.match($('#writing-quality-status').textContent, /完整回复/);
  mode.click();
  input('#writing-question', '第一问');
  await click('#writing-send');
  assert.equal(mode.disabled, false);
  assert.ok($('#writing-quality-status').hidden);
  assert.equal(mode.getAttribute('aria-checked'), 'false');
  assert.equal($('.quality-rate'), null);
  assert.deepEqual(reads, []);
  const work = works[0];
  const owner = { work: work.id };
  input('#writing-question', '我的追问');
  await click('#writing-quality-mode');
  await click('#writing-quality-all');
  await click('.quality-scale button');
  input('#quality-note', '本机评价');
  await click('#quality-save');
  assert.deepEqual(changes[0].owner, owner);
  assert.deepEqual(changes[0].command.range, [work.turns[0].id]);
  assert.equal($('#writing-question').value, '我的追问');
  const pending = Promise.withResolvers();
  const ask = writing.ask;
  writing.ask = async (request, update) => {
    update({ name: '伙伴', state: 'streaming', reply: '还在生成' });
    await pending.promise;
    return ask(request);
  };
  await click('#writing-send');
  assert.equal(all('.quality-rate').length, 1);
  assert.ok($('#writing-quality-all').disabled);
  pending.resolve();
  await settle();
  assert.equal($('#writing-quality-mode').getAttribute('aria-checked'), 'true');
  assert.match($('#writing-quality-all').textContent, /新增 1 条回复/);
  assert.equal(all('.quality-rate').length, 2);
  assert.equal(changes.length, 1);
  await click('#writing-quality-all');
  assert.equal($('#quality-note').value, '本机评价');
  await click('#quality-save');
  assert.deepEqual(
    changes[1].command.range,
    work.turns.map(({ id }) => id),
  );
  assert.deepEqual(reads, [owner]);
  assert.deepEqual(
    asks.map((request) => request.question),
    ['第一问', '我的追问'],
  );
  assert.doesNotMatch(JSON.stringify(asks), /本机评价/);
});

test('067 · 预览侧栏按实际轮次标注讨论、初稿、建议、改写及失败，重新打开可改评或确认移除', async (t) => {
  const turns = [
    turn(),
    turn({ action: 'draft' }),
    ...['cancelled', 'interrupted', 'truncated', 'streaming'].map((state) => turn({ state })),
    turn({ reply: '   ' }),
    turn({ action: 'suggest', rejected: true }),
    turn({ action: 'rewrite', applied: true }),
    turn({ state: 'failed', reply: '' }),
  ];
  const work = manuscript(turns, '私密稿件');
  const { $, all, click, input, open, changes, asks } = await fixture(t, work);
  await open(work);
  await click('#writing-discuss');
  input('#writing-question', '未发送');
  await click('#writing-quality-mode');
  const rates = all('.quality-rate');
  assert.deepEqual(
    rates.map((node) => node.dataset.target),
    [0, 1, 7, 8, 9].map((i) => turns[i].id),
  );
  assert.match(rates[3].getAttribute('aria-label'), /直接改写.*第 9 轮/);
  assert.match($('#writing-quality-all').textContent, /第 10 轮.*5 条回复/);
  const target = turns.at(-1).id;
  const failed = '.quality-rate[data-target="' + target + '"]';
  await click(failed);
  assert.match($('#quality-dialog blockquote').textContent, /生成失败/);
  await click('.quality-chips button');
  await click('.quality-scale button:last-child');
  input('#quality-note', '可再精炼');
  await click('#quality-save');
  assert.deepEqual(changes[0].command, {
    type: 'save',
    target,
    revision: 0,
    rating: '没帮上',
    reasons: ['生成失败'],
    note: '可再精炼',
  });
  await click('#writing-discuss');
  await click('#writing-discuss');
  assert.equal($('#writing-quality-mode').getAttribute('aria-checked'), 'false');
  assert.equal($('#writing-question').value, '未发送');
  await click('#writing-quality-mode');
  assert.match($(failed).textContent, /没帮上/);
  await click(failed);
  assert.equal($('#quality-note').value, '可再精炼');
  await click('.quality-scale button');
  await click('#quality-save');
  await click('#writing-quality-preview');
  assert.match($('#quality-dialog').textContent, /可再精炼/);
  assert.doesNotMatch($('#quality-dialog').textContent, /私密/);
  await click('.quality-record input');
  assert.equal($('.quality-record input').checked, false);
  await click('#quality-return');
  await click(failed);
  await click('#quality-remove');
  assert.equal(changes.length, 2);
  await click('#quality-accept');
  assert.deepEqual(changes[2].command, { type: 'remove', target, revision: 2 });
  assert.ok($('#writing-quality-preview').closest('[hidden]'));
  assert.deepEqual(asks, []);
});

test('067 · 写作和阅读共用唯一弹窗，切换作品后的迟到结果、阅读复位不覆盖当前输入', async (t) => {
  const first = manuscript([turn()]);
  const second = manuscript([turn()]);
  const { $, all, click, input, open, quality, changes } = await fixture(t, first, second);
  const reading = createDiscussionQualityPanel($('#discussion-panel'), $('#discussion-messages'));
  reading.update({ anchor: { scope: 'document' }, document: 'a'.repeat(64) }, [], false);
  assert.equal(all('#quality-dialog').length, 1);
  const pending = Promise.withResolvers();
  const read = quality.read;
  quality.read = (owner) => (owner.work === first.id ? pending.promise : read(owner));
  await open(first);
  await click('#writing-quality-mode');
  await click('#writing-back');
  await open(second);
  assert.equal($('#writing-quality-mode').getAttribute('aria-checked'), 'false');
  await click('#writing-quality-mode');
  await click('.quality-rate');
  input('#quality-note', '第二篇的反馈');
  reading.reset();
  const delayed = await read({ work: first.id });
  delayed.revision = 8;
  pending.resolve(delayed);
  await settle();
  assert.ok($('#quality-dialog').open);
  assert.equal($('#quality-note').value, '第二篇的反馈');
  await click('.quality-scale button');
  await click('#quality-save');
  assert.deepEqual(changes[0].owner, { work: second.id });
  assert.equal(changes[0].command.target, second.turns[0].id);
  assert.equal(changes[0].command.revision, 0);
});

test('068 · 稿件讨论展开后可继续追问，Esc 先退出标注再折叠，生成期间切换不重发', async (t) => {
  const work = manuscript([turn()], '这是稿件');
  const { $, click, input, open, writing, asks } = await fixture(t, work);
  await open(work);
  await click('#writing-discuss');
  const size = '#writing-chat .discussion-size';
  const expanded = () => $(size).getAttribute('aria-expanded');
  const escape = () =>
    $('#writing-question').dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
  input('#writing-question', '这个结尾怎么样');
  await click('#writing-quality-mode');
  await click(size);
  assert.equal(expanded(), 'true');
  assert.equal($('#writing-quality-mode').getAttribute('aria-checked'), 'true');
  escape();
  assert.equal($('#writing-quality-mode').getAttribute('aria-checked'), 'false');
  assert.equal(expanded(), 'true');
  escape();
  assert.equal(expanded(), 'false');
  assert.equal($('#writing-question').value, '这个结尾怎么样');
  const pending = Promise.withResolvers();
  const ask = writing.ask;
  writing.ask = async (request, update) => {
    update({ name: '伙伴', state: 'streaming', reply: '写到这里' });
    await pending.promise;
    return ask(request);
  };
  await click('#writing-send');
  await click(size);
  assert.equal($('.writing-partial').textContent, '写到这里');
  assert.equal($('#writing-stop').hidden, false);
  pending.resolve();
  await settle();
  assert.equal(expanded(), 'true');
  assert.deepEqual(
    asks.map((q) => q.question),
    ['这个结尾怎么样'],
  );
  await click('#writing-discuss');
  await click('#writing-discuss');
  assert.equal(expanded(), 'false');
  await click(size);
  await click('#writing-edit');
  assert.equal($('#writing-chat').classList.contains('discussion-expanded'), false);
});
