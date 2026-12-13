import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createReflectionStore } from '../src/main/reflection-store.ts';
import { deletionChoices } from '../src/renderer/reflection-fields.js';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const uuid = () => crypto.randomUUID();
const title = '可以反悔会让我更愿意尝试吗？';
const finding = {
  hypothesis: '也许你在意能否复原。<img src=x>',
  alternative: '也可能是细节本身值得保留。',
  challenge: '试色片可以取下，你仍然取下了。',
  gap: '还缺一次没有退路的尝试。',
  progress: '区分尝试与最终保留。',
  followUp: '当时是什么让你决定试一试？',
  citations: [1],
};
async function fixture(t) {
  const dom = new JSDOM(html);
  const { window } = dom;
  const { document } = window;
  const original = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window, document });
  const store = createReflectionStore(':memory:');
  t.after(() => {
    store.close();
    window.close();
    Object.assign(globalThis, original);
  });
  const $ = (selector) => document.querySelector(selector);
  const content = $('#reflection-content');
  const dialog = $('#reflection-dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
    dialog.dispatchEvent(new window.Event('close'));
  };
  const action = (label) => {
    const button = [...content.querySelectorAll('button')].find((node) => node.textContent === label);
    assert.ok(button, '未找到 ' + label);
    return button;
  };
  const session = uuid();
  const [question] = store.change({ type: 'create', title, sessions: [session] }).questions;
  const questionId = question.id;
  const token = uuid();
  const group = { id: uuid(), title: '一片蓝', rounds: [{ round: 1, date: '2024-01-02' }] };
  const calls = [],
    commands = [],
    candidates = [];
  let cancelled = 0;
  function append(request, createdAt = '2026-12-12T11:10:00Z') {
    const review = {
      id: uuid(),
      prompt: request.topic,
      reply: '问川的回答',
      state: 'complete',
      createdAt,
      sources: [{ session, title: group.title, ...group.rounds[0], number: 1 }],
    };
    store.saveReview(review, { questionId, ...request.research, finding });
    return store.snapshot().reviews.find((r) => r.id === review.id);
  }
  const service = {
    snapshot: async () => ({ ...store.snapshot(), candidates: structuredClone(candidates) }),
    research: async (command) => {
      commands.push(command);
      store.research(command);
      return service.snapshot();
    },
    start: async (request) => {
      calls.push(request);
      if (!request.recall) return { recallOffer: { token, partners: ['问川'], groups: [group] } };
      return { review: append(request), researchNote: '已存入本机研究档案。' };
    },
    cancel: async () => {
      cancelled++;
    },
  };
  const { createReflectionPanel } = await import('../src/renderer/reflection-panel.js');
  const panel = createReflectionPanel({
    reflection: service,
    settings: {
      companions: async () => ({
        profiles: [{ id: 'wenchuan', name: '问川' }],
        preferences: { defaultId: 'wenchuan' },
      }),
    },
  });
  const openQuestion = async () => {
    await panel.open();
    $('[data-view="questions"]').click();
    $('.reflection-entry').click();
  };
  const start = async () => {
    await openQuestion();
    action('建立研究档案').click();
    await settle();
  };
  return {
    $,
    content,
    action,
    store,
    panel,
    service,
    questionId,
    group,
    token,
    session,
    calls,
    commands,
    candidates,
    cancelled: () => cancelled,
    append,
    openQuestion,
    start,
  };
}

test('045 AC-4/7 建立档案后仍需单独选择场次和发现 Agent，取消不能复用，完成后才展示新版本', async (t) => {
  const { $, content, action, questionId, calls, commands, group, token, cancelled, start } =
    await fixture(t);
  await start();
  assert.deepEqual(commands, [{ type: 'begin', questionId }]);
  assert.match(content.textContent, /还没有研究记录/);
  action('继续研究').click();
  assert.equal($('#reflection-topic').value, title);
  assert.equal(calls.length, 0);
  $('#reflection-start').click();
  await settle();
  const request = {
    topic: title,
    questionId,
    research: { revision: 1, questionVersion: 1 },
    mode: 'independent',
    ids: ['wenchuan'],
  };
  assert.deepEqual(calls, [request]);
  assert.match(content.textContent, /问川.*思想发现 Agent.*最多 3 次.*本机/s);
  assert.doesNotMatch(content.textContent, /也许你在意|问川的回答/);
  assert.ok(!content.innerHTML.includes(token));
  const old = $('#reflection-approve');
  $('#reflection-offer input').click();
  assert.equal(old.disabled, true);
  $('#research-permission').click();
  assert.equal(old.disabled, false);
  $('#reflection-cancel').click();
  await settle();
  old.click();
  assert.equal(cancelled(), 1);
  assert.equal(calls.length, 1);
  $('#reflection-start').click();
  await settle();
  assert.equal($('#research-permission').checked, false);
  $('#research-permission').click();
  assert.equal($('#reflection-approve').disabled, true);
  $('#reflection-offer input').click();
  const approve = $('#reflection-approve');
  approve.click();
  approve.click();
  await settle();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], { ...request, recall: { token, approved: true, selected: [group.id] } });
  assert.match($('#reflection-status').textContent, /已存入本机/);
  action('查看本次研究记录').click();
  assert.match(content.textContent, /第 1 版研究.*进展.*猜想.*另一种解释.*反例.*还缺什么.*一片蓝/s);
  assert.equal(content.querySelector('img'), null);
  action('写下我的回答').click();
  assert.equal($('#reflection-topic').value, '');
  assert.equal($('#reflection-start').disabled, true);
  assert.ok(content.textContent.includes(finding.followUp));
  $('#reflection-topic').value = '我的回答';
  $('#reflection-topic').dispatchEvent(new window.Event('input', { bubbles: true }));
  $('#reflection-start').click();
  await settle();
  assert.deepEqual(calls[3], {
    ...request,
    topic: '我的回答',
    research: { revision: 2, questionVersion: 1 },
  });
  assert.ok(!content.textContent.includes(finding.followUp));
});

test('045 AC-2/7 当年的否定与后来的线索并列，暂停、恢复、关闭和归档均不调用模型', async (t) => {
  const { $, content, action, store, panel, questionId, calls, candidates, commands, append, openQuestion } =
    await fixture(t);
  store.research({ type: 'begin', questionId });
  const review = append({ topic: title, research: { revision: 1, questionVersion: 1 } });
  await openQuestion();
  action('查看研究档案').click();
  action('不认同…').click();
  $('#research-reason').value = '我在意的是后果。<script>';
  action('确认不认同').click();
  await settle();
  assert.deepEqual(commands[0], {
    type: 'decide',
    reviewId: review.id,
    questionId,
    revision: 2,
    choice: 'reject',
    reason: '我在意的是后果。<script>',
  });
  assert.equal(content.querySelector('script'), null);
  $('#reflection-close').click();
  candidates.push({
    questionId,
    session: uuid(),
    date: '2029-04-24T14:00:00Z',
    kind: 'challenge',
    revisit: review.id,
  });
  await panel.open();
  action('查看 1 条待核对的线索').click();
  $('.reflection-entry').click();
  assert.match($('.research-leads').textContent, /没有认同.*后果.*2029-04-24.*反例/s);
  assert.equal(content.querySelector('script'), null);
  action('暂时搁置').click();
  await settle();
  assert.equal($('.research-leads'), null);
  assert.match(content.textContent, /新线索匹配已暂停/);
  for (const button of content.querySelectorAll('button')) {
    assert.doesNotMatch(button.textContent, /继续研究|关闭这个方向|暂时认同|写下我的回答/);
  }
  action('恢复研究').click();
  await settle();
  action('关闭这个方向…').click();
  action('确认关闭这个方向').click();
  await settle();
  assert.equal($('.research-leads'), null);
  assert.match(content.textContent, /我选择不认同.*我选择关闭/s);
  action('归档').click();
  await settle();
  assert.match(content.textContent, /已归档/);
  assert.equal(calls.length, 0);
});

test('045 AC-6/7 删除前说明会清理哪一版，保留的失效出处不能重新作为依据', async (t) => {
  const { $, content, session, store, questionId, append, openQuestion, action } = await fixture(t);
  store.research({ type: 'begin', questionId });
  append({ topic: title, research: { revision: 1, questionVersion: 1 } });
  const impact = store.impact(session);
  const preview = $('#reflection-impact');
  const read = deletionChoices(preview, impact);
  assert.match(preview.textContent, /一并删除此问题的研究档案.*这一版研究与决定/s);
  assert.deepEqual(read(), { token: impact.token, reviews: [], questions: [] });
  store.validateForget(session, read());
  store.forget(session, read());
  await openQuestion();
  action('查看研究档案').click();
  assert.match(content.textContent, /出处已失效/);
  assert.match(content.textContent, /返回长期问题.*分出新问题/);
  assert.doesNotMatch(content.textContent, /写下我的回答|暂时认同…|不认同…/);
  assert.ok(![...content.querySelectorAll('button')].some((button) => button.textContent === '继续研究'));
});

test('045 AC-7 有失效关联时不提供建立研究档案，保留普通回顾与另开分支入口', async (t) => {
  const { content, session, store, openQuestion, action, calls } = await fixture(t);
  const { token } = store.impact(session);
  const selection = { token, reviews: [], questions: [] };
  store.validateForget(session, selection);
  store.forget(session, selection);
  await openQuestion();
  assert.match(content.textContent, /出处已失效.*分出新问题.*选择可用的讨论/s);
  assert.doesNotMatch(content.textContent, /建立研究档案|继续研究/);
  assert.equal(action('分出新问题').disabled, false);
  action('带着这个问题回顾').click();
  assert.equal(calls.length, 0);
  assert.match(content.textContent, /带着长期问题回顾/);
});

test('045 AC-1/7 改写后两次研究保留各自的问法，认可新版不替换旧分歧', async (t) => {
  const { $, content, store, questionId, append, openQuestion, action } = await fixture(t);
  store.research({ type: 'begin', questionId });
  const old = append({ topic: title, research: { revision: 1, questionVersion: 1 } });
  store.research({
    type: 'decide',
    questionId,
    revision: 2,
    reviewId: old.id,
    choice: 'reject',
    reason: '这是两件事。',
  });
  const later = '后果还能挽回吗？';
  store.change({ type: 'rename', id: questionId, title: later });
  append({ topic: later, research: { revision: 3, questionVersion: 2 } }, '2029-02-02T13:00:00Z');
  await openQuestion();
  action('查看研究档案').click();
  const [current, historical] = content.querySelectorAll('.research-edition');
  assert.equal(current.open, true);
  assert.ok(current.textContent.includes(later));
  assert.ok(historical.textContent.includes(title));
  assert.equal(historical.open, false);
  action('暂时认同…').click();
  action('确认暂时认同').click();
  await settle();
  assert.match($('.reflection-scope').textContent, /已有阶段性认识/);
  assert.match(content.textContent, /第 2 版研究.*我选择暂时认同.*第 1 版研究.*我选择不认同.*这是两件事/s);
  action('继续研究').click();
  assert.equal($('#reflection-topic').value, later);
  assert.doesNotMatch(content.textContent, /这是两件事|试色片/);
  action('返回研究档案').click();
  assert.equal(content.querySelectorAll('.research-edition').length, 2);
});

test('045 AC-7 研究失败不重试，保留可编辑的问题，普通回顾不继承研究许可', async (t) => {
  const { $, action, service, start, openQuestion } = await fixture(t);
  await start();
  action('继续研究').click();
  $('#reflection-start').click();
  await settle();
  $('#reflection-offer input').click();
  $('#research-permission').click();
  let count = 0;
  service.start = async () => {
    count++;
    throw Error('材料已过期');
  };
  $('#reflection-approve').click();
  await settle();
  assert.match($('#reflection-status').textContent, /材料已过期/);
  assert.equal($('#reflection-topic').value, title);
  assert.equal($('#research-permission'), null);
  assert.equal(count, 1);
  await openQuestion();
  action('带着这个问题回顾').click();
  let request;
  service.start = async (input) => {
    request = input;
    return { note: '没有发现' };
  };
  $('#reflection-start').click();
  await settle();
  assert.equal(request.questionId !== undefined, true);
  assert.equal(request.research, undefined);
});

test('045 写下新回答可以只存本机，原否定继续有效，刷新与同步不外发', async (t) => {
  const { $, content, action, store, questionId, calls, append, openQuestion } = await fixture(t);
  store.research({ type: 'begin', questionId });
  const r = append({ topic: title, research: { revision: 1, questionVersion: 1 } });
  store.research({
    type: 'decide',
    questionId,
    revision: 2,
    reviewId: r.id,
    choice: 'reject',
    reason: '我还不认可。',
  });
  await openQuestion();
  action('查看研究档案').click();
  action('写下我的回答').click();
  assert.equal(action('只把回答留在本机').disabled, true);
  $('#reflection-topic').value = '现在我有另一种看法，先留给自己。';
  $('#reflection-topic').dispatchEvent(new window.Event('input', { bubbles: true }));
  action('只把回答留在本机').click();
  await settle();
  assert.match(content.textContent, /现在我有另一种看法/);
  assert.deepEqual(calls, []);
  const project = store.snapshot().research[0];
  assert.equal(project.decisions[0].choice, 'reject');
  assert.equal(project.editions[0].responses.length, 1);
  assert.equal(project.status, 'waiting');
  store.change({ type: 'settings', questions: true, reviews: true });
  assert.doesNotMatch(JSON.stringify(store.preview()), /现在我有另一种看法/);
});

test('045 跨年再审后，同页保留否定理由和后来新增的独立依据', async (t) => {
  const { content, action, store, questionId, append, openQuestion } = await fixture(t);
  store.research({ type: 'begin', questionId });
  const old = append({ topic: title, research: { revision: 1, questionVersion: 1 } });
  store.research({
    type: 'decide',
    questionId,
    revision: 2,
    reviewId: old.id,
    choice: 'reject',
    reason: '我当时在意的是谁会被影响。',
  });
  const review = {
    id: uuid(),
    createdAt: '2099-04-11T12:00:00Z',
    prompt: title,
    reply: '本次回答',
    state: 'complete',
    sources: [...old.sources, { session: uuid(), number: 2, round: 1, date: '2099-04-01', title: '转行记' }],
  };
  store.saveReview(review, {
    questionId,
    revision: 3,
    questionVersion: 1,
    finding: { ...finding, hypothesis: '能回到原岗位会让尝试更容易吗？', citations: [1, 2] },
  });
  await openQuestion();
  action('查看研究档案').click();
  const latest = content.querySelector('.research-edition');
  assert.match(latest.textContent, /谁会被影响.*新增的依据见 \[2\].*转行记/s);
  assert.match(latest.textContent, /待核对/);
});
