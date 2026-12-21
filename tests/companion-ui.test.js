import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const profiles = ['博远', '问川', '砚秋', '明辨', '求真', '知行', '第七位'].map((name, index) => ({
  id: 'p' + index,
  name,
  description: name + '的讨论方式',
}));

async function fixture(t) {
  const dom = new JSDOM(html);
  const { window } = dom;
  const { document, Option } = window;
  Object.assign(globalThis, { window, document, Option });
  t.after(() => {
    dom.window.close();
    for (const key of ['window', 'document', 'Option']) delete globalThis[key];
  });
  const $ = (selector) => document.querySelector(selector);
  const calls = [],
    dismissed = [],
    preferencesSaved = [];
  let preferences = {
    defaultId: 'p0',
    sources: { current: true, shelf: true, work: false, viewpoints: false, daily: false, inbox: false },
  };
  const saved = { id: 'session', document: 'book', anchor: { text: '知足者富。' }, turns: [] };
  const api = {
    settings: {
      companions: async () => ({ profiles, preferences }),
      saveCompanions: async (value) => {
        preferencesSaved.push(value);
        preferences = value;
        return { profiles, preferences };
      },
      model: async () => ({}),
      vault: async () => ({ preferences: {} }),
      webSearch: async () => ({ keySource: 'none' }),
    },
    discussion: {
      get: async () => structuredClone(saved),
      list: async () => (saved.turns.length ? [saved] : []),
      create: async () => structuredClone(saved),
      dismiss: async (...args) => {
        dismissed.push(args);
        return true;
      },
      cancel: async (id) => {
        assert.equal(id, saved.id);
        calls.at(-1).stopped = true;
      },
      ask: (...args) =>
        new Promise((resolve) => {
          const [id, question, retryOf, update, options] = args;
          const turnId = 't' + (calls.length + 1);
          const turn = { id: turnId, question, reply: '', state: 'streaming', sources: [] };
          calls.push({
            id,
            question,
            retryOf,
            options,
            argCount: args.length,
            update,
            finish: (data) => {
              const complete = { ...turn, state: 'complete', ...data };
              saved.turns.push(complete);
              update({ type: 'turn', turn: structuredClone(complete) });
              resolve(structuredClone(saved));
            },
          });
          update({ type: 'turn', turn });
        }),
    },
    sync: {},
  };
  window.readingAssistant = api;
  const { createDiscussionPanel } = await import(
    '../src/renderer/discussion-panel.js?' + crypto.randomUUID()
  );
  const panel = createDiscussionPanel({
    openSource() {},
    onVisibility() {},
    onChanged() {},
    sameAnchor(a, b) {
      return a.text === b.text;
    },
  });
  panel.setDocument({ id: saved.document });
  const open = () => panel.open({ anchor: saved.anchor });
  const prompt = $('#discussion-question');
  const type = (text, inputType = 'insertText') => {
    prompt.value = text;
    prompt.dispatchEvent(new window.InputEvent('input', { bubbles: true, inputType }));
  };
  const key = (value, isComposing = false) =>
    prompt.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, isComposing }),
    );
  async function send(text) {
    type(text);
    $('#discussion-form').requestSubmit();
    await settle();
    return calls.at(-1);
  }
  return { api, $, calls, dismissed, open, panel, prompt, type, key, send, saved, preferencesSaved };
}

function speech(index, overrides = {}) {
  const { id, name } = profiles[index];
  return {
    id: 'speech' + index,
    name,
    partnerId: id,
    version: 1,
    text: name + '的想法[1]',
    phase: 'first',
    state: 'complete',
    ...overrides,
  };
}

test('选区与历史共用伙伴，正文、粘贴和输入法确认都不会选人，键盘 @ 可切换并延续到重开', async (t) => {
  const { $, calls, open, panel, prompt, type, key, send } = await fixture(t);
  await open();
  assert.match($('#companion-switch').textContent, /博远/);
  type('mail@');
  assert.equal($('#companion-menu').hidden, true);
  type('@', 'insertFromPaste');
  assert.equal($('#companion-menu').hidden, true);
  type('@');
  assert.equal($('#companion-menu').hidden, false);
  key('Escape');
  assert.equal($('#companion-menu').hidden, true);
  type('@');
  key('ArrowDown');
  key('Enter', true);
  assert.equal(prompt.value, '@');
  prompt.dispatchEvent(new window.CompositionEvent('compositionstart'));
  $('#discussion-form').requestSubmit();
  prompt.dispatchEvent(new window.CompositionEvent('compositionend'));
  assert.equal(calls.length, 0);
  type('@问');
  key('Enter');
  assert.equal(prompt.value, '');
  assert.match($('#companion-switch').textContent, /问川/);
  const text = '原话是“@博远 你说呢”，可以联系 a@b.test';
  const first = await send(text);
  assert.deepEqual(first.options, { ids: ['p1'], mode: 'independent' });
  assert.equal(first.question, text);
  first.finish({ speeches: [speech(1, { name: '旧署名' })], reply: '兼容摘要' });
  await settle();
  assert.match($('.companion-speech strong').textContent, /旧署名/);
  assert.doesNotMatch($('#discussion-messages').textContent, /兼容摘要/);
  panel.close(false);
  await open();
  assert.match($('#companion-switch').textContent, /问川/);
  assert.equal(calls.length, 1);
  const second = await send('继续刚才的想法');
  assert.deepEqual(second.options, first.options);
  second.finish({ speeches: [speech(1)] });
  await settle();
});

test('两位默认独答，交叉回应须另选，停下保留部分回复和唯一出处，重试不重复指定人选', async (t) => {
  const { $, open, send, calls } = await fixture(t);
  await open();
  const add = () => {
    $('#companion-add').click();
    $('[data-partner-id="p2"]').click();
  };
  add();
  assert.equal($('#companion-exchange').checked, false);
  assert.match($('#companion-budget').textContent, /2 条/);
  const first = await send('你们各自怎么看？');
  assert.deepEqual(first.options, { ids: ['p0', 'p2'], mode: 'independent' });
  first.finish({
    speeches: [speech(0), speech(2)],
    reply: '两段[1]',
    sources: [{ number: 1, kind: 'library', title: '原文', text: '知足者富。' }],
  });
  await settle();
  assert.equal(document.querySelectorAll('.discussion-source').length, 1);
  assert.equal(document.querySelectorAll('.companion-speech').length, 2);
  assert.match($('#companion-switch').textContent, /博远/);
  add();
  $('#companion-exchange').click();
  $('#companion-add').click();
  assert.equal($('#companion-menu').hidden, true);
  assert.match($('#companion-notice').textContent, /仅两位/);
  assert.match($('#companion-budget').textContent, /4 条/);
  const second = await send('请再回应对方。');
  assert.equal(second.options.mode, 'exchange');
  assert.equal($('#stop-discussion').hidden, false);
  $('#stop-discussion').click();
  assert.equal(second.stopped, true);
  second.finish({
    state: 'cancelled',
    speeches: [
      speech(0),
      speech(2),
      speech(0, { phase: 'response', state: 'cancelled', text: '未说完' }),
      speech(2, { phase: 'response', state: 'pending', text: '' }),
    ],
  });
  await settle();
  assert.match($('.discussion-turn:last-child').textContent, /回应砚秋.*已停止.*未说完.*未执行/s);
  assert.equal($('#companion-exchange').checked, false);
  const retry = $('.discussion-turn:last-child button');
  assert.match(retry.textContent, /博远/);
  retry.click();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].retryOf, 't2');
  assert.equal(calls[2].argCount, 4);
  calls[2].finish({ retryOf: 't2', speeches: [speech(0, { phase: 'response', replyTo: 'speech2' })] });
  await settle();
  assert.match($('.discussion-turn:last-child').textContent, /回应砚秋/);
  assert.doesNotMatch($('#discussion-messages').textContent, /重试/);
});

test('邀请仅可接受一次，联网词可改，拒绝或重开后旧按钮失效', async (t) => {
  const { $, open, send, calls, dismissed, panel } = await fixture(t);
  await open();
  const invite = { kind: 'invite', partnerId: 'p2', reason: '对照一下原句。' };
  const web = { kind: 'web', query: '公开话题', reason: '检验这个推测。' };
  async function suggest(suggestion) {
    const call = await send('知足会怎样？');
    call.finish({ speeches: [speech(0)], suggestion });
    await settle();
    return $('.companion-suggestion .primary');
  }
  const accept = await suggest(invite);
  assert.equal(calls.length, 1);
  accept.click();
  accept.click();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].question, '');
  assert.deepEqual(calls[1].options, { accept: 't1' });
  calls[1].finish({
    question: calls[0].question,
    action: 'invite',
    acceptedFrom: 't1',
    speeches: [speech(2)],
  });
  await settle();
  assert.match($('#companion-switch').textContent, /砚秋/);
  assert.equal(document.querySelectorAll('.discussion-question').length, 1);
  const search = await suggest(web);
  const input = $('.companion-suggestion input');
  assert.equal(input.value, web.query);
  input.value = '  内在动机  ';
  search.click();
  assert.deepEqual(calls[3].options, { accept: 't3', query: '内在动机' });
  calls[3].finish({
    action: 'web',
    state: 'failed',
    acceptedFrom: 't3',
    speeches: [speech(0, { state: 'failed' })],
  });
  await settle();
  assert.match($('.discussion-turn:last-child').textContent, /重新提出联网要求/);
  assert.equal($('.discussion-turn:last-child button'), null);
  const ignored = await suggest(web);
  $('.companion-suggestion button:last-child').click();
  ignored.click();
  assert.deepEqual(dismissed, [['session', 't5']]);
  const stale = await suggest(invite);
  panel.close(false);
  await open();
  stale.click();
  assert.equal(calls.length, 6);
  assert.equal($('.companion-suggestion'), null);
});

test('089 AC-4 旧设置只保存默认伙伴，知识库显示查阅说明和可刷新的索引状态', async (t) => {
  const { $, open, send, preferencesSaved, api } = await fixture(t);
  const status = { mirrorSha: 'a'.repeat(40), indexedSha: 'a'.repeat(40), files: 8, current: false };
  api.settings.vault = async () => ({ ...status });
  const dialog = $('#settings-dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  await import('../src/renderer/settings-panel.js?' + crypto.randomUUID());
  $('#open-settings').click();
  await settle();
  const select = $('#settings-default-companion');
  assert.equal(select.options.length, 7);
  assert.equal($('#settings-companions-form input, #settings-vault-section input'), null);
  assert.equal($('#settings-save-vault'), null);
  assert.doesNotMatch(dialog.textContent, /保存检索范围|关闭工作笔记|本次提问的授权/);
  const vault = $('#settings-vault-section');
  assert.equal($('[data-section="settings-vault-section"]').textContent, '个人知识库');
  assert.match(vault.textContent, /书架和个人知识库.*日记、收件箱和过往讨论原话.*相关摘录.*所选模型/s);
  assert.match(vault.textContent, /只看这本书.*别查知识库.*别翻以前的讨论/);
  const message = $('#settings-vault-status');
  assert.match(message.textContent, /等待索引更新/);
  assert.doesNotMatch(message.textContent, /已就绪/);
  const check = $('#settings-check-vault');
  status.current = true;
  check.click();
  assert.equal(check.disabled, true);
  await settle();
  assert.match(message.textContent, /镜像 aaaaaaaa.*索引 aaaaaaaa.*已就绪，共 8 个文件/);
  api.settings.vault = async () => {
    throw Error('索引暂不可用');
  };
  check.click();
  await settle();
  assert.equal(message.textContent, '索引暂不可用');
  assert.equal(check.disabled, false);
  select.value = 'p6';
  $('#settings-save-companions').click();
  await settle();
  assert.deepEqual(preferencesSaved, [{ defaultId: 'p6' }]);
  assert.equal($('#settings-companions-status').textContent, '默认伙伴已保存。');
  $('#close-settings').click();
  await open();
  assert.match($('#companion-switch').textContent, /第七位/);
  for (let i = 0; i < 6; i++) {
    $('#companion-add').click();
    $(`[data-partner-id="p${i}"]`).click();
  }
  assert.equal($('#companion-add').hidden, true);
  assert.equal($('#companion-exchange-row').hidden, true);
  assert.match($('#companion-budget').textContent, /7 条/);
  $('#companion-chips button').click();
  assert.match($('#companion-budget').textContent, /6 条/);
  $('#companion-add').click();
  $('[data-partner-id="p6"]').click();
  const call = await send('分别说说。');
  assert.deepEqual(
    call.options.ids,
    profiles.map((profile) => profile.id),
  );
  call.finish({ speeches: [speech(0)] });
  await settle();
  api.settings.companions = async () => {
    throw new Error('读取失败');
  };
  await open();
  assert.equal($('#ask-discussion').disabled, true);
  assert.match($('#discussion-status').textContent, /读取失败/);
});

test('伙伴配置损坏时可重新保存默认伙伴，失效建议有反馈', async (t) => {
  const { $, open, api, preferencesSaved, send } = await fixture(t);
  const dialog = $('#settings-dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  const normal = api.settings.companions;
  const sources = {
    current: false,
    shelf: false,
    work: false,
    viewpoints: false,
    daily: false,
    inbox: false,
  };
  api.settings.companions = async () => ({
    profiles,
    preferences: { defaultId: 'p0', sources },
    error: '无法读取伙伴设置，请重新选择并保存。',
  });
  await import('../src/renderer/settings-panel.js?' + crypto.randomUUID());
  $('#open-settings').click();
  await settle();
  assert.equal($('#settings-companions-status').textContent, '无法读取伙伴设置，请重新选择并保存。');
  assert.equal($('.companion-sources'), null);
  $('#settings-save-companions').click();
  await settle();
  assert.deepEqual(preferencesSaved, [{ defaultId: 'p0' }]);
  $('#close-settings').click();
  api.settings.companions = normal;
  await open();
  api.discussion.dismiss = async () => false;
  const call = await send('还有不同看法吗？');
  call.finish({ speeches: [speech(0)], suggestion: { kind: 'invite', partnerId: 'p1', reason: '换个角度' } });
  await settle();
  $('.companion-suggestion button:last-child').click();
  await settle();
  assert.match($('#discussion-status').textContent, /失效/);
});

for (const webRequested of [false, true]) {
  test('050 AC-5 多人未完成时只重试点名发言，旧按钮不重发，联网=' + webRequested, async (t) => {
    const { open, send, calls } = await fixture(t);
    await open();
    const first = await send(webRequested ? '请上网查成就动机。' : '你们怎么看？');
    first.finish({
      state: 'cancelled',
      webRequested,
      speeches: [
        speech(0, { state: 'failed', text: '' }),
        speech(1, { state: 'cancelled', text: '' }),
        speech(2, { state: 'pending', text: '' }),
      ],
    });
    await settle();
    const buttons = () => [...document.querySelectorAll('.discussion-turn:first-child button')];
    const consent = webRequested ? '同意重新联网并' : '';
    assert.deepEqual(
      buttons().map((b) => b.textContent),
      [consent + '重试博远的发言', consent + '重试问川的发言'],
    );
    const second = buttons()[1];
    second.click();
    second.click();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].retryOf, 't1');
    assert.deepEqual(calls[1].options, { retrySpeech: 'speech1', ...(webRequested && { retryWeb: true }) });
    calls[1].finish({ retryOf: 't1', retrySpeech: 'speech1', speeches: [speech(1)] });
    await settle();
    second.click();
    assert.equal(calls.length, 2);
    assert.deepEqual(
      buttons().map((b) => b.textContent),
      [consent + '重试博远的发言'],
    );
    buttons()[0].click();
    assert.deepEqual(calls[2].options, { retrySpeech: 'speech0', ...(webRequested && { retryWeb: true }) });
    calls[2].finish({ retryOf: 't1', retrySpeech: 'speech0', speeches: [speech(0)] });
    await settle();
    assert.equal(buttons().length, 0);
  });
}

test('重试之前直接要求的联网提问，按钮先说明会再次联网', async (t) => {
  const { $, open, send, calls } = await fixture(t);
  await open();
  const first = await send('请只联网查成就动机');
  first.finish({ state: 'failed', webRequested: true, speeches: [speech(0, { state: 'failed' })] });
  await settle();
  const button = $('.discussion-turn button');
  assert.match(button.textContent, /同意重新联网并重试博远/);
  button.click();
  assert.deepEqual(calls[1].options, { retryWeb: true });
  assert.equal(calls[1].retryOf, 't1');
  calls[1].finish({ retryOf: 't1', speeches: [speech(0)] });
  await settle();
});
