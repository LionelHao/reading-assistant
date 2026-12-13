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
const token = crypto.randomUUID();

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
  const dismissed = [];
  const changed = [];
  const discussion = {
    list: async () => [],
    create: async () => structuredClone(session),
    dismiss: async (...args) => {
      dismissed.push(args);
      return true;
    },
    ask: async (id, text, retryOf, update, options) => {
      calls.push({ id, text, retryOf, options });
      if (!options.recall) {
        return {
          ...structuredClone(session),
          recallOffer: {
            token,
            partners: options.ids.map((target) => profiles.find((item) => item.id === target).name),
            title: '知足 <img src="fake">',
            rounds: [
              { round: 1, date: '2024-10-01' },
              { round: 3, date: '2024-10-02' },
            ],
            body: '不在预览内的往期原话',
          },
        };
      }
      const reply = {
        id: 'turn',
        question: text,
        reply: '今天的回答',
        state: 'complete',
        sources: [],
        ...(options.recall.approved && { action: 'recall' }),
        ...discussion.overrides,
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
  return { $, prompt, calls, dismissed, changed, panel, open, submit, discussion };
}

test('026 AC-7 授权前只见本轮原问和命中信息，双击确认仍只按原收件人与模式发送一次', async (t) => {
  const { $, calls, changed, dismissed, submit } = await fixture(t);
  $('#companion-add').click();
  $('[data-partner-id="mingbian"]').click();
  $('#companion-exchange').click();
  await submit();
  const card = $('.discussion-recall');
  assert.equal(changed.length, 0);
  assert.equal($('.discussion-turn'), null);
  assert.equal(document.activeElement, card.querySelector('h3'));
  assert.equal(card.querySelector('.discussion-question').textContent, question);
  assert.equal(card.querySelector('img'), null);
  assert.match(card.textContent, /知足 <img.*2024-10-01 · 第 1 轮.*2024-10-02 · 第 3 轮/s);
  assert.match(card.textContent, /本轮模型.*问川、明辨.*保存和同步/s);
  assert.doesNotMatch(card.outerHTML, /往期原话/);
  assert.equal(card.outerHTML.includes(token), false);
  assert.equal($('#discussion-form').hidden, true);
  assert.equal($('#ask-discussion').disabled, true);
  assert.equal($('#stop-discussion').hidden, true);
  const agree = card.querySelector('.primary');
  agree.click();
  agree.click();
  card.querySelector('button:nth-child(2)').click();
  await settle();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], {
    id: 'session',
    text: question,
    retryOf: undefined,
    options: { ids: ['wenchuan', 'mingbian'], mode: 'exchange', recall: { token, approved: true } },
  });
  assert.equal($('.discussion-recall'), null);
  assert.deepEqual(changed, ['book']);
  assert.deepEqual(dismissed, []);
  assert.match($('.discussion-turn').textContent, /关了读书榜.*本轮回看.*今天的回答/s);
  assert.doesNotMatch($('.discussion-turn').textContent, /邀请伙伴/);
});

test('026 AC-7 只聊这次继续原问题，取消编辑和关闭令原按钮失效', async (t) => {
  const { $, calls, prompt, dismissed, panel, open, submit } = await fixture(t);
  await submit();
  const stale = $('.discussion-recall .primary');
  const key = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  document.activeElement.dispatchEvent(key);
  assert.equal(key.defaultPrevented, true);
  assert.equal(document.activeElement, prompt);
  assert.equal(prompt.value, question);
  assert.equal(prompt.readOnly, false);
  stale.click();
  assert.equal(calls.length, 1);
  await submit();
  $('.discussion-recall button:last-child').click();
  assert.equal(prompt.value, question);
  assert.equal(calls.length, 2);
  await submit();
  const previous = $('.discussion-recall .primary');
  panel.close(false);
  assert.equal($('.discussion-recall'), null);
  await open();
  previous.click();
  assert.equal(calls.length, 3);
  assert.deepEqual(
    dismissed,
    Array.from({ length: 3 }, () => ['session', token]),
  );
  await submit();
  $('.discussion-recall button:nth-child(2)').click();
  await settle();
  assert.equal(calls.length, 5);
  assert.deepEqual(calls[4].options, {
    ids: ['wenchuan'],
    mode: 'independent',
    recall: { token, approved: false },
  });
  assert.equal(calls[4].text, question);
  assert.doesNotMatch($('.discussion-turn').textContent, /已同意/);
});

test('026 AC-5 过期后恢复输入，回看中断须重新同意', async (t) => {
  const { $, submit, prompt, discussion } = await fixture(t);
  await submit();
  discussion.failure = new Error('已过期');
  $('.discussion-recall .primary').click();
  await settle();
  assert.match($('#discussion-status').textContent, /已过期/);
  assert.equal(prompt.value, question);
  assert.equal($('#ask-discussion').disabled, false);
  discussion.failure = undefined;
  discussion.overrides = { state: 'interrupted', reply: '部分回复' };
  await submit();
  $('.discussion-recall .primary').click();
  await settle();
  assert.match($('.discussion-turn').textContent, /部分回复.*重新提问并确认/s);
  assert.equal($('.discussion-turn button'), null);
});

test('026 AC-7 切换资料后晚到的回看提示自动撤销', async (t) => {
  const { $, submit, panel, dismissed, discussion } = await fixture(t);
  const { ask } = discussion;
  const wait = Promise.withResolvers();
  discussion.ask = async (...args) => {
    await wait.promise;
    return ask(...args);
  };
  await submit();
  panel.setDocument({ id: 'different' });
  wait.resolve();
  await settle();
  assert.equal($('.discussion-recall'), null);
  assert.deepEqual(dismissed, [['session', token]]);
});
