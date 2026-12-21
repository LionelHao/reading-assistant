import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const profiles = [
  { id: 'wenchuan', name: '问川', description: '善于追问' },
  { id: 'mingbian', name: '明辨', description: '寻找反例' },
];
const question = '关了读书榜之后，我还会读书吗？';

async function fixture(t) {
  const dom = new JSDOM(html);
  const { window } = dom;
  const { document, Option } = window;
  Object.assign(globalThis, { window, document, Option });
  t.after(() => {
    dom.window.close();
    for (const key of ['window', 'document', 'Option']) delete globalThis[key];
  });
  const session = { id: 'session', document: 'book', anchor: { text: '知足者富。' }, turns: [] };
  const calls = [];
  const changed = [];
  const discussion = {
    list: async () => [],
    create: async () => structuredClone(session),
    ask: async (id, text, retryOf, update, options) => {
      calls.push({ id, text, retryOf, options });
      const reply = {
        id: 'turn',
        question: text,
        reply: '今天的回答',
        state: 'complete',
        sources: [],
      };
      if (discussion.failure) throw discussion.failure;
      update({ type: 'turn', turn: reply });
      return { ...session, turns: [reply] };
    },
  };
  window.readingAssistant = {
    settings: { companions: async () => ({ profiles, preferences: { defaultId: 'wenchuan' } }) },
    discussion,
  };
  const { createDiscussionPanel } = await import(
    '../src/renderer/discussion-panel.js?' + crypto.randomUUID()
  );
  const panel = createDiscussionPanel({
    onChanged: (id) => changed.push(id),
    onVisibility() {},
    sameAnchor: (a, b) => a.text === b.text,
  });
  const $ = (selector) => document.querySelector(selector);
  const prompt = $('#discussion-question');
  const submit = () => {
    prompt.value = question;
    $('#discussion-form').requestSubmit();
    return settle();
  };
  panel.setDocument({ id: session.document });
  const open = () => panel.open({ anchor: session.anchor });
  await open();
  return { $, prompt, calls, changed, panel, open, submit, discussion };
}

test('089 AC-4 相关旧话直接接续，多位伙伴和交叉讨论模式只发送一次', async (t) => {
  const { $, calls, changed, submit } = await fixture(t);
  $('#companion-add').click();
  $('[data-partner-id="mingbian"]').click();
  $('#companion-exchange').click();
  await submit();
  assert.deepEqual(calls, [
    {
      id: 'session',
      text: question,
      retryOf: undefined,
      options: { ids: ['wenchuan', 'mingbian'], mode: 'exchange' },
    },
  ]);
  assert.deepEqual(changed, ['book']);
  assert.equal($('.discussion-recall, .work-permission'), null);
  assert.equal($('#discussion-form').hidden, false);
  assert.equal($('#ask-discussion').disabled, false);
  assert.equal($('#stop-discussion').hidden, true);
  assert.match($('.discussion-turn').textContent, /关了读书榜.*今天的回答/s);
  assert.doesNotMatch($('.discussion-turn').textContent, /邀请伙伴|已同意|只聊这次/);
});

test('089 AC-4 未保存的失败提问可直接修改重发，旧版回看中断记录保留部分回复', async (t) => {
  const { $, submit, prompt, discussion, calls, panel } = await fixture(t);
  discussion.failure = new Error('未保存问题');
  await submit();
  assert.match($('#discussion-status').textContent, /未保存问题/);
  assert.equal(prompt.value, question);
  assert.equal($('#ask-discussion').disabled, false);
  discussion.failure = undefined;
  await submit();
  assert.equal(calls.length, 2);
  assert.equal($('.discussion-recall'), null);
  assert.equal($('.discussion-reply').textContent.trim(), '今天的回答');

  const legacy = {
    id: 'legacy',
    document: 'book',
    anchor: { text: '知足者富。' },
    turns: [{ id: 'past', action: 'recall', question, sources: [], state: 'interrupted', reply: '部分回复' }],
  };
  discussion.list = async () => [legacy];
  discussion.get = async () => structuredClone(legacy);
  await panel.open({ ids: ['legacy'] });
  assert.match($('.discussion-turn').textContent, /关了读书榜.*已同意本轮回看.*部分回复.*上次生成中断/s);
  assert.doesNotMatch($('.discussion-turn').textContent, /重新提问并确认|许可已使用/);
  assert.equal($('.discussion-turn button'), null);
  assert.equal(calls.length, 2);
});

test('089 AC-4 切换资料后晚到的回答不覆盖新资料，也不弹回看提示', async (t) => {
  const { $, submit, panel, discussion, calls } = await fixture(t);
  const { ask } = discussion;
  const wait = Promise.withResolvers();
  discussion.ask = async (...args) => {
    await wait.promise;
    return ask(...args);
  };
  await submit();
  panel.setDocument({ id: 'different' });
  await panel.open({ anchor: { text: '新的划线' } });
  wait.resolve();
  await settle();
  assert.equal(calls.length, 1);
  assert.equal($('.discussion-recall, .discussion-turn'), null);
  assert.equal($('#discussion-anchor').textContent, '新的划线');
  assert.equal($('#discussion-form').hidden, false);
  assert.equal($('#ask-discussion').disabled, false);
});
