import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createDiscussionQuality } from '../src/main/application/discussion-quality.ts';
import { overallReasons, singleReasons } from '../src/main/domain/discussion-quality.ts';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const uuid = () => crypto.randomUUID();
const book = 'a'.repeat(64);
const profiles = [
  { id: 'mingbian', name: '明辨', description: '拆解论点' },
  { id: 'wenchuan', name: '问川', description: '追问' },
];
const turn = (extra = {}) => ({
  id: uuid(),
  question: '仅原问可见',
  reply: '仅原答可见',
  sources: [],
  state: 'complete',
  ...extra,
});
const session = (turns = [turn()], anchor = { scope: 'selection', text: '仅划线可见' }) => ({
  id: uuid(),
  document: book,
  turns,
  anchor,
});
const speech = (index, extra = {}) => ({
  id: uuid(),
  partnerId: profiles[index].id,
  name: profiles[index].name,
  phase: 'first',
  text: '独答内容',
  state: 'complete',
  ...extra,
});
async function fixture(t, ...sessions) {
  const { window } = new JSDOM(html);
  const { document } = window;
  const saved = {};
  for (const name of ['window', 'document', 'Option', 'Event', 'CustomEvent']) {
    saved[name] = globalThis[name];
    globalThis[name] = window[name];
  }
  t.after(() => {
    window.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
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
  $('#reader-view').hidden = false;
  function input(selector, value) {
    const field = $(selector);
    field.value = value;
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  async function click(selector) {
    const button = $(selector);
    assert.ok(button && !button.disabled && !button.closest('[hidden]'), selector);
    button.click();
    await settle();
  }

  const get = (id) => sessions.find((item) => item.id === id);
  // 使用正式服务校验窗口发出的对象、版本和范围，只替换本机文件读写。
  const notes = new Map();
  const service = createDiscussionQuality(
    { withSession: (id, run) => run(structuredClone(get(id))) },
    {
      read: async (id) => structuredClone(notes.get(id)),
      write: async (record) => notes.set(record.session, structuredClone(record)),
    },
  );
  const changes = [],
    reads = [],
    asks = [],
    other = [];
  const quality = {
    read: async (owner) => {
      reads.push(owner);
      return service.read(owner);
    },
    change: async (owner, command) => {
      changes.push({ owner, command });
      return service.change(owner, command);
    },
  };
  const discussion = {
    list: async () => sessions.map(({ id, anchor, turns }) => ({ id, anchor, turns: turns.length })),
    get: async (id) => structuredClone(get(id)),
    ask: async (id, question, retryOf, update, options) => {
      asks.push({ id, question, retryOf, options });
      const answer = turn({ question, reply: '追问的回复' });
      update({ type: 'turn', turn: { ...answer, state: 'streaming', reply: '回复中' } });
      get(id).turns.push(answer);
      update({ type: 'turn', turn: structuredClone(answer) });
      return structuredClone(get(id));
    },
    propose: async () => other.push('propose'),
  };
  window.readingAssistant = {
    quality,
    discussion,
    settings: { companions: async () => ({ profiles, preferences: { defaultId: profiles[0].id } }) },
    sync: { status: async () => other.push('sync') },
  };
  const { createDiscussionPanel } = await import('../src/renderer/discussion-panel.js?' + uuid());
  const panel = createDiscussionPanel({
    openSource() {},
    onVisibility() {},
    onChanged: () => other.push('changed'),
    sameAnchor: (a, b) => a.text === b.text,
  });
  panel.setDocument({ id: book });
  const open = async (item = sessions[0]) => {
    await panel.open({ anchor: item.anchor });
    await settle();
  };
  return { $, all, click, input, open, panel, quality, reads, changes, asks, other };
}

test('067 · 空选区和全文预览、未完成或空白回复显示等待提示，不能提前读写标注', async (t) => {
  const cases = [
    session([], { text: '仅高亮', highlighted: true }),
    session([
      turn({ state: 'cancelled' }),
      turn({ state: 'interrupted' }),
      turn({ state: 'truncated' }),
      turn({ state: 'streaming' }),
      turn({ reply: '   ' }),
    ]),
  ];
  const { open, $, reads, changes } = await fixture(t, ...cases);
  for (const item of [...cases, { anchor: { scope: 'document' } }, { anchor: { text: '新选区' } }]) {
    await open(item);
    assert.equal($('#quality-mode').closest('[hidden]'), null);
    assert.ok($('#quality-mode').disabled);
    assert.equal($('#quality-status').hidden, false);
    assert.match($('#quality-status').textContent, /完整回复/);
    $('#quality-mode').click();
    assert.equal($('.quality-rate'), null);
  }
  assert.deepEqual([reads, changes], [[], []]);
});

test('067 · 全文讨论可标单条及整场，切换到不合法的锚点时退出并隐藏开关', async (t) => {
  const full = session([turn(), turn({ state: 'failed', reply: '' })], { scope: 'document', text: '' });
  const invalid = [
    session([turn()], { scope: 'document', text: '越界选文' }),
    session([turn()], { scope: 'selection', text: '   ' }),
    session([turn()], { scope: 'other', text: '未知范围' }),
  ];
  const { open, $, click, reads, changes } = await fixture(t, full, ...invalid);
  await open();
  assert.equal($('#quality-mode').getAttribute('aria-checked'), 'false');
  assert.deepEqual(reads, []);
  await click('#quality-mode');
  await click('.quality-rate');
  await click('.quality-scale button');
  await click('#quality-save');
  await click('#quality-all');
  assert.doesNotMatch($('#quality-dialog').textContent, /划线/);
  await click('.quality-scale button');
  await click('#quality-save');
  const owner = { document: book, session: full.id };
  assert.deepEqual(
    changes.map((entry) => entry.owner),
    [owner, owner],
  );
  assert.equal(changes[0].command.target, full.turns[0].id);
  assert.deepEqual(
    changes[1].command.range,
    full.turns.map((item) => item.id),
  );
  await click('#delete-discussion');
  assert.match($('#delete-discussion-description').textContent, /本机保存的质量标注也会移除/);
  await click('#cancel-delete-discussion');
  for (const item of invalid) {
    await open(item);
    assert.ok($('#quality-mode').hidden);
    assert.equal($('#quality-mode').getAttribute('aria-checked'), 'false');
    assert.equal($('.quality-rate'), null);
  }
  assert.deepEqual(reads, [owner]);
});

test('读失败可重新开启，Esc 先处理未保存的说明，再退出标注而不关闭讨论', async (t) => {
  const { open, $, click, input, panel, quality, changes } = await fixture(t, session());
  const read = quality.read;
  quality.read = async () => {
    throw new Error('暂时无法读取');
  };
  await open();
  await click('#quality-mode');
  assert.match($('#quality-status').textContent, /暂时无法读取/);
  assert.equal($('#quality-mode').getAttribute('aria-checked'), 'false');
  assert.equal($('.quality-rate'), null);
  quality.read = read;
  await click('#quality-mode');
  await click('#quality-all');
  input('#quality-note', '还在想怎么表达');
  const cancel = new window.Event('cancel', { cancelable: true });
  $('#quality-dialog').dispatchEvent(cancel);
  assert.equal(cancel.defaultPrevented, true);
  await click('#quality-accept');
  assert.equal($('#quality-dialog').open, false);
  assert.equal($('#quality-mode').getAttribute('aria-checked'), 'true');
  const escape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  $('#quality-all').dispatchEvent(escape);
  assert.ok(escape.defaultPrevented);
  assert.equal($('#quality-mode').getAttribute('aria-checked'), 'false');
  assert.ok(panel.visible);
  assert.deepEqual(changes, []);
});

test('按发言标注同一伙伴的独答和回应，保留失败轮的已完成发言、重试和旧回复', async (t) => {
  const first = speech(0),
    second = speech(1);
  const exchange = turn({
    speeches: [
      first,
      second,
      speech(0, { phase: 'response', replyTo: second.id, text: '第三条发言' }),
      speech(1, { phase: 'response', replyTo: first.id }),
    ],
  });
  const failed = turn({ state: 'failed', speeches: [speech(0), speech(1, { state: 'failed' })] });
  const retry = turn({ retryOf: failed.id, speeches: [speech(1)] });
  const legacy = turn();
  const item = session([legacy, exchange, failed, retry]);
  const { open, $, all, input, click, panel, reads, changes, asks, other } = await fixture(t, item);
  await open();
  assert.equal($('#quality-mode').getAttribute('aria-checked'), 'false');
  assert.equal($('.quality-rate'), null);
  assert.deepEqual(reads, []);
  input('#discussion-question', '未发送的草稿');
  await click('#quality-mode');
  const owner = { document: book, session: item.id };
  assert.deepEqual(reads, [owner]);
  const targets = [
    legacy.id,
    ...exchange.speeches.map((s) => exchange.id + '/' + s.id),
    ...failed.speeches.map((s) => failed.id + '/' + s.id),
    retry.id + '/' + retry.speeches[0].id,
  ];
  assert.deepEqual(
    all('.quality-rate').map((b) => b.dataset.target),
    targets,
  );
  assert.equal($('.discussion-question .quality-rate'), null);
  await click(`[data-target="${targets[3]}"]`);
  assert.match($('#quality-dialog').textContent, /第三条发言/);
  assert.ok($('#quality-save').disabled);
  await click('.quality-scale button');
  await click('#quality-save');
  assert.deepEqual(changes, [
    {
      owner,
      command: { type: 'save', revision: 0, target: targets[3], rating: '有帮助', reasons: [], note: '' },
    },
  ]);
  assert.doesNotMatch(all('.quality-rate')[1].textContent, /有帮助/);
  assert.match(all('.quality-rate')[3].textContent, /有帮助/);
  await click('#quality-mode');
  assert.equal($('#discussion-question').value, '未发送的草稿');
  assert.equal($('.quality-rate'), null);
  await click('#quality-mode');
  panel.close(false);
  await open();
  assert.equal($('#quality-mode').getAttribute('aria-checked'), 'false');
  await click('#quality-mode');
  assert.match(all('.quality-rate')[3].textContent, /有帮助/);
  assert.deepEqual([asks, other], [[], []]);
});

test('单条标注写入失败保留输入，未保存修改可放弃，移除须单独确认', async (t) => {
  const item = session();
  const { open, $, all, click, input, quality, changes } = await fixture(t, item);
  await open();
  await click('#quality-mode');
  await click('.quality-rate');
  assert.deepEqual(
    all('.quality-chips button').map((n) => n.textContent),
    singleReasons,
  );
  await click('.quality-scale button');
  await click('.quality-chips button:first-child');
  await click('.quality-chips button:last-child');
  assert.equal($('#quality-note').maxLength, 300);
  input('#quality-note', '先保留我的说明');
  const change = quality.change;
  quality.change = async () => {
    throw new Error('本机无法写入');
  };
  await click('#quality-save');
  assert.ok($('#quality-dialog').open);
  assert.match($('#quality-error').textContent, /本机无法写入/);
  assert.equal($('#quality-note').value, '先保留我的说明');
  assert.doesNotMatch($('.quality-rate').textContent, /有帮助/);
  quality.change = change;
  await click('#quality-save');
  assert.deepEqual(changes[0].command.reasons, [singleReasons[0], singleReasons.at(-1)]);
  await click('.quality-rate');
  input('#quality-note', '这次先不保存');
  await click('#quality-cancel');
  await click('#quality-resume');
  assert.equal($('#quality-note').value, '这次先不保存');
  await click('#quality-cancel');
  await click('#quality-accept');
  await click('.quality-rate');
  assert.equal($('#quality-note').value, '先保留我的说明');
  await click('#quality-remove');
  assert.equal(changes.length, 1);
  await click('#quality-accept');
  assert.deepEqual(changes[1].command, { type: 'remove', target: item.turns[0].id, revision: 1 });
  assert.ok($('#quality-preview').closest('[hidden]'));
  await click('#delete-discussion');
  assert.match($('#delete-discussion-description').textContent, /质量标注/);
});

test('整场可先评，续聊后只主动更新范围，预览不附带划线、问答或自动发送说明', async (t) => {
  const one = turn({ speeches: [speech(0), speech(1)] });
  const item = session([one]);
  const { open, $, all, click, input, changes, asks, other } = await fixture(t, item);
  await open();
  await click('#quality-mode');
  await click('#quality-all');
  assert.deepEqual(
    all('.quality-chips button').map((n) => n.textContent),
    overallReasons,
  );
  await click('.quality-scale button:last-child');
  all('.quality-chips button')
    .find((node) => node.textContent === '反复绕圈')
    .click();
  const note = '<img src=x>说明仅供本机预览';
  input('#quality-note', note);
  await click('#quality-save');
  const range = one.speeches.map((s) => one.id + '/' + s.id);
  assert.deepEqual(changes[0].command, {
    type: 'save',
    target: 'all',
    revision: 0,
    range,
    rating: '没帮上',
    reasons: ['反复绕圈'],
    note,
  });
  await click('.quality-rate');
  await click('.quality-scale button');
  await click('#quality-save');
  assert.match($('#quality-all').textContent, /没帮上/);
  await click('#quality-preview');
  assert.equal(all('.quality-record').length, 2);
  const preview = $('#quality-dialog');
  assert.ok(preview.textContent.includes(note));
  assert.equal(preview.querySelector('img'), null);
  assert.doesNotMatch(preview.textContent, /仅原问可见|仅原答可见|仅划线可见|独答内容/);
  const chosen = all('.quality-record input');
  assert.ok(chosen.every((box) => box.checked));
  chosen[0].click();
  assert.equal(chosen[0].checked, false);
  assert.equal(chosen[1].checked, true);
  assert.ok(all('.quality-record')[0].querySelector('[hidden]'));
  assert.equal(all('.quality-record')[1].querySelector('[hidden]'), null);
  await click('#quality-return');
  assert.deepEqual([asks, other], [[], []]);
  assert.equal(changes.length, 2);
  input('#discussion-question', '我的追问');
  $('#discussion-form').requestSubmit();
  await settle();
  assert.deepEqual(asks, [
    {
      id: item.id,
      question: '我的追问',
      retryOf: undefined,
      options: { ids: ['mingbian'], mode: 'independent' },
    },
  ]);
  assert.equal(changes.length, 2);
  assert.match($('#quality-all').textContent, /第\s*1\s*轮/);
  await click('#quality-all');
  assert.equal($('#quality-note').value, note);
  await click('#quality-save');
  assert.deepEqual(changes[2].command.range, [...range, item.turns[1].id]);
  assert.match($('#quality-all').textContent, /第\s*2\s*轮/);
});

test('067/089 · 追问回复晚到时保留正在编辑的标注，旧讨论摘录不计入评价', async (t) => {
  const item = session();
  const { open, $, all, click, input, changes, asks } = await fixture(t, item);
  const pending = Promise.withResolvers();
  window.readingAssistant.discussion.ask = async (id, question, retryOf, update, options) => {
    asks.push({ id, question, retryOf, options });
    return pending.promise;
  };
  await open();
  await click('#quality-mode');
  input('#discussion-question', '这和过去的讨论有什么关系？');
  $('#discussion-form').requestSubmit();
  await click('.quality-rate');
  await click('.quality-scale button');
  input('#quality-note', '正在写给上一条回复的说明');
  const followup = turn({
    question: asks[0].question,
    reply: '上次的疑问也涉及这一点。[1]',
    sources: [{ number: 1, kind: 'project', title: '过往讨论的来源', memory: { session: uuid(), round: 3 } }],
  });
  item.turns.push(followup);
  pending.resolve(structuredClone(item));
  await settle();
  assert.equal($('.discussion-recall'), null);
  assert.match($('#discussion-messages').textContent, /上次的疑问/);
  assert.equal($('#quality-mode').getAttribute('aria-checked'), 'true');
  assert.ok($('#quality-dialog').open);
  assert.equal($('#quality-note').value, '正在写给上一条回复的说明');
  await click('#quality-save');
  assert.equal(changes[0].command.target, item.turns[0].id);
  assert.equal(all('.quality-rate').length, 2);
  await click('#quality-all');
  await click('.quality-scale button');
  await click('#quality-save');
  assert.deepEqual(changes[1].command.range, [item.turns[0].id, followup.id]);
  assert.doesNotMatch(JSON.stringify(changes), /过往讨论的来源/);
  assert.ok(!JSON.stringify(changes).includes(followup.sources[0].memory.session));
  assert.equal(asks.length, 1);
  assert.equal(asks[0].options.recall, undefined);
  assert.equal($('.discussion-recall'), null);
});

test('067 · 历史载入失败恢复原菜单和标注入口，迟到失败不能重置后来打开的讨论', async (t) => {
  const a = session();
  const b = session([turn()], { text: '读取失败的选区' });
  const c = session([turn()], { text: '后来打开的选区' });
  const { open, $, click, input, reads } = await fixture(t, a, b, c);
  const discussion = window.readingAssistant.discussion;
  const get = discussion.get;
  let pending = Promise.withResolvers();
  discussion.get = (id) => (id === b.id ? pending.promise : get(id));
  await open();
  input('#discussion-question', '原讨论中的草稿');
  await click('#quality-mode');
  const history = $('#discussion-history');
  function select(id) {
    history.value = id;
    history.dispatchEvent(new window.Event('change'));
  }
  select(b.id);
  pending.reject(new Error('历史暂时不可读'));
  await settle();
  assert.equal(history.value, a.id);
  assert.match($('#discussion-status').textContent, /历史暂时不可读/);
  assert.equal($('#discussion-question').value, '原讨论中的草稿');
  assert.equal($('#quality-mode').getAttribute('aria-checked'), 'false');
  await click('#quality-mode');
  assert.equal($('.quality-rate').dataset.target, a.turns[0].id);
  pending = Promise.withResolvers();
  select(b.id);
  select(c.id);
  await settle();
  await click('#quality-mode');
  pending.reject(new Error('迟到的错误'));
  await settle();
  assert.equal(history.value, c.id);
  assert.doesNotMatch($('#discussion-status').textContent, /迟到的错误/);
  assert.equal($('.quality-rate').dataset.target, c.turns[0].id);
  assert.deepEqual(
    reads.map(({ session }) => session),
    [a.id, a.id, c.id],
  );
});

test('慢读取在切换历史后到达，不会替换新讨论的标注或写入目标', async (t) => {
  const a = session(),
    b = session([turn()], { scope: 'selection', text: '新选区' });
  const { open, $, click, quality, changes } = await fixture(t, a, b);
  const pending = Promise.withResolvers();
  const read = quality.read;
  quality.read = (owner) => (owner.session === a.id ? pending.promise : read(owner));
  await open();
  await click('#quality-mode');
  const history = $('#discussion-history');
  history.value = b.id;
  history.dispatchEvent(new window.Event('change'));
  await settle();
  assert.equal($('#quality-mode').getAttribute('aria-checked'), 'false');
  await click('#quality-mode');
  const delayed = await read({ session: a.id, document: book });
  delayed.revision = 8;
  delayed.entries.push({
    target: 'all',
    rating: '没帮上',
    reasons: [],
    note: '旧标注',
    scope: { round: 1, replies: 1 },
  });
  pending.resolve(delayed);
  await settle();
  assert.ok($('#quality-preview').closest('[hidden]'));
  assert.equal($('.quality-rate').dataset.target, b.turns[0].id);
  await click('.quality-rate');
  await click('.quality-scale button');
  await click('#quality-save');
  assert.deepEqual(changes[0].owner, { document: book, session: b.id });
  assert.equal(changes[0].command.revision, 0);
});

test('保存未完成时双击只写一次，迟到的结果不关闭另一场的新编辑器', async (t) => {
  const a = session();
  const b = session([turn()], { scope: 'selection', text: '另一处划线' });
  const { open, panel, $, click, quality, input, changes } = await fixture(t, a, b);
  const pending = Promise.withResolvers();
  const change = quality.change;
  quality.change = async (owner, command) => {
    const result = await change(owner, command);
    await pending.promise;
    return result;
  };
  await open();
  await click('#quality-mode');
  await click('.quality-rate');
  await click('.quality-scale button');
  const save = $('#quality-save');
  save.click();
  save.click();
  await settle();
  assert.equal(changes.length, 1);
  panel.close(false);
  await open(b);
  await click('#quality-mode');
  await click('#quality-all');
  input('#quality-note', '另一场未保存的说明');
  pending.resolve();
  await settle();
  assert.ok($('#quality-dialog').open);
  assert.equal($('#quality-note').value, '另一场未保存的说明');
  assert.doesNotMatch($('.quality-rate').textContent, /有帮助/);
  assert.equal(changes.length, 1);
});

test('053 AC-4 空白失败、重试及旧版失败均可评价，标注不会重发', async (t) => {
  const failed = () =>
    turn({ state: 'failed', reply: '', speeches: [speech(0, { state: 'failed', text: '' })] });
  const first = failed();
  const retry = { ...failed(), retryOf: first.id };
  const legacy = turn({ state: 'failed', reply: '' });
  const item = session([first, retry, legacy]);
  const { open, $, all, click, changes, asks } = await fixture(t, item);
  await open();
  await click('#quality-mode');
  const range = [first, retry].map((x) => x.id + '/' + x.speeches[0].id).concat(legacy.id);
  assert.deepEqual(
    all('.quality-rate').map((b) => b.dataset.target),
    range,
  );
  for (const target of range) {
    await click(`[data-target="${target}"]`);
    assert.match($('#quality-dialog blockquote').textContent, /生成失败/);
    assert.equal($('.quality-chips button').textContent, '生成失败');
    await click('.quality-chips button');
    await click('.quality-scale button:last-child');
    await click('#quality-save');
    assert.equal(changes.at(-1).command.target, target);
    assert.deepEqual(changes.at(-1).command.reasons, ['生成失败']);
  }
  await click('#quality-all');
  await click('.quality-scale button:last-child');
  await click('#quality-save');
  assert.deepEqual(changes.at(-1).command.range, range);
  assert.deepEqual(asks, []);
});
