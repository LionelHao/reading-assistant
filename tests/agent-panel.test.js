import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');

function speech(id, text, sourceNumbers = [], state = 'complete') {
  return { id, name: id, text, sourceNumbers, state, phase: 'first' };
}

async function fixture(t, turns = []) {
  const { window } = new JSDOM(html);
  const { document, Option } = window;
  Object.assign(globalThis, { window, document, Option });
  t.after(() => {
    window.close();
    for (const key of ['window', 'document', 'Option']) delete globalThis[key];
  });
  const $ = (selector) => document.querySelector(selector);
  const session = { id: 'session', document: 'book', anchor: { text: '晨光透过树叶。' }, turns };
  const decisions = [],
    stopped = [],
    opened = [],
    resolutions = [];
  const discussion = {
    get: async () => structuredClone(session),
    list: async () => [{ ...session, turns: 1 }],
    respondPermission: async (...args) => decisions.push(args),
    cancel: async (id) => stopped.push(id),
    resolveCitation: async (...args) => {
      resolutions.push(args);
      return turns[0].sources.find((source) => source.number === args[3]);
    },
  };
  const settings = {
    companions: async () => ({
      profiles: [{ id: 'boyuan', name: '博远' }],
      preferences: { defaultId: 'boyuan' },
    }),
  };
  window.readingAssistant = { discussion, settings, sync: {} };
  const { createDiscussionPanel } = await import(
    '../src/renderer/discussion-panel.js?' + crypto.randomUUID()
  );
  const panel = createDiscussionPanel({
    openSource(source) {
      opened.push(source);
    },
    onVisibility() {},
    onChanged() {},
  });
  panel.setDocument({ id: session.document });
  const open = () => panel.open({ ids: [session.id] });
  await open();
  function ask() {
    const pending = Promise.withResolvers();
    let update;
    discussion.ask = (_id, _text, _retry, send) => {
      update = send;
      return pending.promise;
    };
    $('#discussion-question').value = '比较工作项目';
    $('#discussion-form').requestSubmit();
    const turn = { id: crypto.randomUUID(), question: '比较工作项目', sources: [], agentVersion: 1 };
    const publish = (text = '', state = 'streaming') => {
      const saved = {
        ...turn,
        state,
        speeches: [speech('伙伴', text, [], state)],
        searchNote: '知识库命中 9 条',
      };
      update({ type: 'turn', turn: saved });
      if (state !== 'streaming') {
        session.turns.push(saved);
        pending.resolve(structuredClone(session));
      }
    };
    publish();
    return {
      publish,
      progress: (message) => update({ type: 'progress', message }),
      confirm: (token) => update({ type: 'permission', kind: 'work', token, turnId: turn.id }),
    };
  }
  return { $, open, panel, ask, decisions, stopped, opened, resolutions, discussion };
}

test('060 AC-1/15 只显示当前阶段，正文出现后收起，停止后保留已展示的内容', async (t) => {
  const { $, open, ask, stopped } = await fixture(t);
  const run = ask();
  run.progress('正在理解问题……');
  assert.equal($('#discussion-status').textContent, '正在理解问题……');
  run.progress('正在阅读项目文档……');
  assert.equal($('#discussion-status').textContent, '正在阅读项目文档……');
  assert.doesNotMatch($('#discussion-messages').textContent, /正在|命中/u);
  run.publish('**先看**注册');
  assert.equal($('.discussion-reply strong').textContent, '先看');
  run.progress('正在组织回答……');
  assert.equal($('#discussion-status').textContent, '');
  assert.equal($('#stop-discussion').hidden, false);
  $('#stop-discussion').click();
  assert.deepEqual(stopped, ['session']);
  run.publish('**先看**注册', 'cancelled');
  await settle();
  await open();
  assert.match($('#discussion-messages').textContent, /先看注册.*已停止/su);
  assert.doesNotMatch($('#discussion-panel').textContent, /正在阅读项目文档|正在组织回答|知识库命中/u);
  assert.equal($('#stop-discussion').hidden, true);
});

test('060 AC-8 点击才定位，同轮其他伙伴的同号来源、无效编号、已撤销的来源不能打开', async (t) => {
  const source = { kind: 'library', number: 1, text: '晨光', document: 'book', sourceStart: 0 };
  const turn = {
    agentVersion: 1,
    id: 'turn',
    question: '光在哪里？',
    state: 'complete',
    sources: [source],
    speeches: [
      speech('甲', '原文［１］，另一个[8]。代码 `[2]`，链接 [来源【3】](https://example.org/)。', [1]),
      speech('乙', '另一个【1】', []),
    ],
  };
  const { $, opened, resolutions, discussion } = await fixture(t, [turn]);
  const buttons = [...document.querySelectorAll('.discussion-citation')];
  assert.deepEqual(
    buttons.map((b) => b.textContent),
    ['［１］', '[8]', '【1】'],
  );
  assert.equal($('.discussion-sources'), null);
  assert.equal($('#discussion-status').textContent, '');
  assert.deepEqual(resolutions, []);
  for (const button of buttons.slice(1)) {
    assert.equal(button.disabled, false);
    button.click();
    assert.equal($('#discussion-status').textContent, '未找到对应的引用来源');
  }
  assert.deepEqual(opened, []);
  buttons[0].click();
  await settle();
  assert.deepEqual(resolutions, [['session', 'turn', '甲', 1]]);
  assert.deepEqual(opened, [source]);
  assert.equal($('#discussion-status').textContent, '');
  discussion.resolveCitation = async () => null;
  buttons[0].click();
  await settle();
  assert.equal($('#discussion-status').textContent, '未找到对应的引用来源');
  assert.deepEqual(opened, [source]);
  assert.doesNotMatch($('#discussion-messages').textContent, /生成失败|重试/u);
});

test('060 AC-8 点击网页编号先读当时摘录，打开网页再核对一次，不沿用缓存授权', async (t) => {
  const source = { kind: 'web', number: 2, text: '当时的原文', url: 'https://example.org/' };
  const turn = {
    agentVersion: 1,
    id: 'turn',
    question: '查证',
    state: 'complete',
    sources: [source],
    speeches: [speech('甲', '来源[2]。', [2])],
  };
  const { $, opened, discussion } = await fixture(t, [turn]);
  assert.equal($('.discussion-sources'), null);
  $('.discussion-citation').click();
  await settle();
  assert.equal($('.discussion-sources details').open, true);
  assert.equal($('.discussion-sources blockquote').textContent, '当时的原文');
  assert.deepEqual(opened, []);
  discussion.resolveCitation = async () => null;
  $('.discussion-sources button').click();
  await settle();
  assert.deepEqual(opened, []);
  assert.equal($('#discussion-status').textContent, '未找到对应的引用来源');
});

test('089 AC-4 工作笔记查阅不弹确认，旧事件不能阻碍进度、停止或重开', async (t) => {
  const { $, open, panel, ask, decisions, stopped } = await fixture(t);
  const initial = ask();
  initial.progress('正在理解问题……');
  initial.confirm('token-1');
  assert.equal($('.work-permission'), null);
  assert.doesNotMatch($('#discussion-panel').innerHTML, /token-1|仅本次允许/u);
  assert.equal($('#discussion-form').hidden, false);
  initial.progress('正在查阅个人知识库……');
  assert.equal($('#discussion-status').textContent, '正在查阅个人知识库……');
  initial.publish('建议先改注册。', 'complete');
  await settle();
  assert.equal($('#ask-discussion').disabled, false);
  panel.close();
  await open();
  assert.match($('#discussion-messages').textContent, /建议先改注册/);
  assert.equal($('.work-permission'), null);
  const stoppedRun = ask();
  stoppedRun.confirm('token-2');
  $('#stop-discussion').click();
  stoppedRun.publish('', 'cancelled');
  await settle();
  assert.equal($('.work-permission'), null);
  assert.deepEqual(stopped, ['session']);
  assert.deepEqual(decisions, []);
});

test('089 AC-3/4 本机旧讨论原话仅在点击引文并核验后展示，收起和失效后不留副本', async (t) => {
  const source = {
    kind: 'project',
    number: 1,
    title: '过往讨论 · 《道德经》 · 2024-03-01 · 第 2 轮',
    memory: { session: 'older', round: 2 },
    text: '用户：我给作者写了一封信。\n明辨：<img src="fake"> [1]',
    url: 'https://example.org/',
  };
  const turn = {
    agentVersion: 1,
    id: 'turn',
    question: '如果没人看我的文章呢？',
    state: 'complete',
    sources: [{ ...source, text: '脱敏占位' }],
    speeches: [speech('问川', '那封信也有一位读者。[1]', [1])],
  };
  const { $, opened, resolutions, discussion } = await fixture(t, [turn]);
  const click = async () => {
    $('.discussion-citation').click();
    await settle();
  };
  let valid = true;
  discussion.resolveCitation = async (...args) => {
    resolutions.push(args);
    return valid ? source : null;
  };
  assert.deepEqual(resolutions, []);
  assert.equal($('.discussion-memory'), null);
  assert.doesNotMatch($('#discussion-messages').textContent, /脱敏占位|我给作者|道德经/);
  await click();
  assert.equal($('.discussion-memory strong').textContent, '[1] ' + source.title);
  assert.equal($('.discussion-memory blockquote').textContent, source.text);
  assert.equal(
    $('.discussion-memory img, .discussion-memory a, .discussion-memory .discussion-citation'),
    null,
  );
  $('.discussion-memory button').click();
  assert.equal($('.discussion-memory'), null);
  await click();
  valid = false;
  await click();
  assert.deepEqual(
    resolutions,
    Array.from({ length: 3 }, () => ['session', 'turn', '问川', 1]),
  );
  assert.equal($('.discussion-memory'), null);
  assert.equal($('#discussion-status').textContent, '未找到对应的引用来源');
  const delay = Promise.withResolvers();
  discussion.resolveCitation = () => delay.promise;
  await click();
  discussion.resolveCitation = async () => null;
  await click();
  delay.resolve(source);
  await settle();
  assert.equal($('.discussion-memory'), null);
  assert.equal($('#discussion-status').textContent, '未找到对应的引用来源');
  assert.deepEqual(opened, []);
});

test('068 · 阅读生成中切换布局保留草稿、选文与伙伴，关闭重开后恢复侧栏', async (t) => {
  const { $, open, ask, panel, stopped, decisions } = await fixture(t);
  const size = $('#discussion-panel .discussion-size');
  const question = $('#discussion-question');
  const partner = $('#companion-switch').textContent;
  const run = ask();
  run.publish('前半句');
  question.value = '我的下一问';
  for (const expanded of [true, false, true]) {
    size.click();
    assert.equal(size.getAttribute('aria-expanded'), String(expanded));
    assert.equal(size.getAttribute('aria-label'), expanded ? '折叠讨论' : '展开讨论');
    assert.equal($('#discussion-question'), question);
    assert.equal(question.value, '我的下一问');
    assert.equal($('#companion-switch').textContent, partner);
    assert.equal($('#discussion-anchor').textContent, '晨光透过树叶。');
    assert.equal($('#stop-discussion').hidden, false);
  }
  run.publish('前半句和后半句', 'complete');
  await settle();
  assert.match($('.discussion-reply').textContent, /前半句和后半句/);
  assert.equal(size.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(stopped, []);
  assert.deepEqual(decisions, []);
  panel.close();
  await open();
  assert.equal(size.getAttribute('aria-expanded'), 'false');
});
