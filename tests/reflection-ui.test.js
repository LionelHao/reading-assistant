import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { affectedRecords, changeRecords } from '../src/main/domain/reflection-records.ts';

const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const uuid = () => crypto.randomUUID();
const profiles = [
  { id: 'wenchuan', name: '问川', description: '追问' },
  { id: 'mingbian', name: '明辨', description: '拆解论点' },
  { id: 'qiuzhen', name: '求真', description: '刨根问底' },
];

async function fixture(t) {
  const dom = new JSDOM(html);
  const { window } = dom;
  const { document, Option } = window;
  const saved = {};
  for (const [name, value] of Object.entries({
    window,
    document,
    Option,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
  })) {
    saved[name] = globalThis[name];
    globalThis[name] = value;
  }
  t.after(() => {
    dom.window.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
  const $ = (selector) => document.querySelector(selector);
  const all = (selector) => [...document.querySelectorAll(selector)];
  const action = (label) => {
    const item = all('#reflection-content button').find((el) => el.textContent === label);
    assert.ok(item, label);
    return item;
  };
  const input = (selector, value) => {
    const el = $(selector);
    el.value = value;
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
    el.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  for (const dialog of all('dialog')) {
    dialog.showModal = () => {
      dialog.open = true;
    };
    dialog.close = () => {
      dialog.open = false;
      dialog.dispatchEvent(new window.Event('close'));
    };
  }
  const session = {
    id: uuid(),
    document: 'book',
    anchor: { text: '划线' },
    turns: [{ id: uuid(), question: '只在原书旁出现', reply: '答复', sources: [], state: 'complete' }],
  };
  const token = uuid();
  const groups = ['重新阅读', '门框 <img src=x>', '另一场'].map((title, i) => ({
    id: uuid(),
    title,
    partners: ['求真'],
    rounds: [{ round: 1, date: 2020 + i + '-01-01' }],
    body: '不要在选择时显示这句话',
  }));
  const offer = { token, groups, partners: ['问川', '明辨'] };
  const sourceIds = [session.id, uuid(), uuid()];
  const review = {
    id: uuid(),
    prompt: '开放式思想回顾',
    createdAt: '2026-12-12T12:15:21Z',
    state: 'complete',
    reply: '**问川**\n\n再读一次有什么变化？[1]\n<img src="invalid">',
    invalid: [],
    sources: [0, 2].map((i, j) => ({
      session: sourceIds[i],
      round: 1,
      title: groups[i].title,
      number: j + 1,
      date: groups[i].rounds[0].date,
    })),
  };
  let state = {
    questions: [],
    marks: [],
    reviews: [],
    settings: { questions: false, reviews: false },
    removed: [],
    revision: 0,
  };
  const changes = [],
    calls = [],
    sends = [],
    published = [],
    removed = [];
  let cancels = 0;
  const reflection = {
    snapshot: async () => Object.freeze(structuredClone(state)),
    change: async (command) => {
      changes.push(command);
      state = changeRecords(state, command, uuid);
      return reflection.snapshot();
    },
    impact: async (id) => ({ token, ...affectedRecords(state, id) }),
    start: async (request) => {
      calls.push(request);
      if (!request.recall) return { recallOffer: offer };
      state = { ...state, reviews: [review] };
      return { review: structuredClone(review) };
    },
    cancel: async () => {
      cancels++;
    },
    preview: async () => ({
      token,
      files: [{ path: '长期问题/稿本.json', content: '原始同步文字 <img src=x>' }],
    }),
    publish: async (ticket) => {
      published.push(ticket);
      return { message: '已核对 1 条记录。' };
    },
  };
  const discussion = {
    list: async () => [session],
    get: async () => structuredClone(session),
    ask: async (_id, text, _retry, _update, options) => {
      sends.push({ text, options });
      return options.recall ? structuredClone(session) : { ...session, recallOffer: offer };
    },
    remove: async (...args) => {
      removed.push(args);
      return { remote: false };
    },
    dismiss: async () => true,
  };
  window.readingAssistant = {
    reflection,
    discussion,
    settings: { companions: async () => ({ profiles, preferences: { defaultId: 'wenchuan' } }) },
  };
  const { createDiscussionPanel } = await import('../src/renderer/discussion-panel.js?' + uuid());
  const panel = createDiscussionPanel({ onVisibility() {}, onChanged() {}, sameAnchor: () => true });
  panel.setDocument({ id: 'book' });
  const openBook = () => panel.open({ ids: [session.id] });
  const openPage = async () => {
    $('#open-reflection').click();
    await settle();
  };
  return {
    $,
    all,
    action,
    input,
    openPage,
    openBook,
    session,
    offer,
    review,
    sourceIds,
    calls,
    changes,
    sends,
    removed,
    reflection,
    published,
    state: () => state,
    cancels: () => cancels,
  };
}

test('037 AC-4/5/6 书架无主题回顾仅在提交后查找，独立选择首尾两场，取消或重开均重新授权', async (t) => {
  const { $, all, input, action, openPage, offer, calls, cancels, review, changes } = await fixture(t);
  await openPage();
  assert.equal($('#reflection-dialog').open, true);
  input('#reflection-topic', '尚在写');
  input('#reflection-topic', '');
  input('#reflection-from', '2026-12-12');
  input('#reflection-to', '2025-04-02');
  assert.equal($('#reflection-start').disabled, true);
  input('#reflection-from', '2019-01-01');
  const people = all('#reflection-partners input');
  people[1].click();
  assert.equal($('#reflection-exchange').checked, false);
  $('#reflection-exchange').click();
  people[2].click();
  assert.equal($('#reflection-exchange').checked, false);
  people[2].click();
  $('#reflection-exchange').click();
  assert.equal(calls.length, 0);
  $('#reflection-form').requestSubmit();
  await settle();
  assert.deepEqual(calls, [
    { topic: '', from: '2019-01-01', to: '2025-04-02', ids: ['wenchuan', 'mingbian'], mode: 'exchange' },
  ]);
  const offerPage = $('#reflection-content');
  assert.doesNotMatch(offerPage.textContent, /不要在选择时|只在原书旁出现/);
  assert.match(offerPage.textContent, /问川、明辨.*交叉.*求真.*第 1 轮/s);
  assert.equal(offerPage.querySelector('img'), null);
  assert.ok(!offerPage.innerHTML.includes(offer.token));
  assert.ok(!offerPage.innerHTML.includes(offer.groups[0].id));
  const former = $('#reflection-approve');
  assert.equal(former.disabled, true);
  $('#reflection-offer input').click();
  $('#reflection-cancel').click();
  await settle();
  former.click();
  assert.equal(cancels(), 1);
  assert.equal(calls.length, 1);
  assert.equal($('#reflection-exchange').checked, true);
  $('#reflection-start').click();
  await settle();
  const choices = all('#reflection-offer input');
  assert.ok(choices.every((el) => !el.checked));
  choices[0].click();
  choices[2].click();
  const approve = $('#reflection-approve');
  approve.click();
  approve.click();
  await settle();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], {
    ...calls[0],
    recall: { token: offer.token, approved: true, selected: [offer.groups[0].id, offer.groups[2].id] },
  });
  assert.equal($('.reflection-reply strong').textContent, '问川');
  assert.equal($('.reflection-reply img'), null);
  assert.equal(all('.reflection-references li').length, 2);
  assert.equal(changes.length, 0);
  action('挑一个方向继续想').click();
  assert.equal($('#reflection-start').disabled, true);
  assert.equal($('#reflection-topic').value, '');
  input('#reflection-topic', '再说说做笔记');
  $('#reflection-start').click();
  await settle();
  assert.deepEqual(calls[3], {
    topic: '再说说做笔记',
    parentId: review.id,
    ids: ['wenchuan', 'mingbian'],
    mode: 'independent',
  });
  $('#reflection-close').click();
  await settle();
  assert.equal(cancels(), 2);
  assert.equal($('#reflection-dialog').open, false);
  await openPage();
  $('[data-view="reviews"]').click();
  $('.reflection-entry').click();
  assert.match($('.reflection-reply').textContent, /再读一次/);
  assert.equal(calls.length, 4);
});

test('037 AC-6 接续只从独立问句挑选，点选后可编辑，提交前不查找也不带入旧答复', async (t) => {
  const { $, all, input, action, openPage, calls, review, state } = await fixture(t);
  const direction = '当变化很难察觉，你靠什么判断继续下去是否值得？';
  state().reviews.push({
    ...review,
    reply: [
      '**问川**',
      '你问过先看展签是不是更好？',
      '> 当时的问题有没有答案？',
      '“以下是旧记录。这一句是原话吗？”',
      '这一句有引文吗？[1]',
      '回看[1]能说明什么？',
      '【事实】只在旧答复中保留这一句。[1]',
      '【追问】' + direction,
      '**明辨**',
      '这个判断还需要检验。怎样才能证伪它？',
      direction,
      '你会怎样做一次小实验？',
      '你会选哪一个场景？',
    ].join('\n\n'),
  });
  await openPage();
  $('[data-view="reviews"]').click();
  $('.reflection-entry').click();
  action('挑一个方向继续想').click();
  const options = all('#reflection-directions button');
  assert.deepEqual(
    options.map((el) => el.textContent),
    [direction, '怎样才能证伪它？', '你会怎样做一次小实验？'],
  );
  assert.equal($('#reflection-topic').value, '');
  assert.equal($('#reflection-start').disabled, true);
  options[0].click();
  assert.equal($('#reflection-topic').value, direction);
  assert.equal($('#reflection-start').disabled, false);
  assert.equal(calls.length, 0);
  input('#reflection-topic', '我能做什么来检验这个判断？');
  $('#reflection-start').click();
  await settle();
  assert.deepEqual(calls, [
    {
      topic: '我能做什么来检验这个判断？',
      parentId: review.id,
      ids: ['wenchuan'],
      mode: 'independent',
    },
  ]);
});

test('037 AC-6/7 确认问题与关联各自选择，改写保留版本，分叉、合并、拆开后仍可指定主题', async (t) => {
  const { $, input, action, openPage, changes, reflection, review, sourceIds, calls, state } =
    await fixture(t);
  state().reviews.push(review);
  await openPage();
  $('[data-view="reviews"]').click();
  $('.reflection-entry').click();
  action('留下长期问题…').click();
  assert.equal($('#reflection-question-title').value, '');
  assert.equal(changes.length, 0);
  assert.equal($('.reflection-check input').checked, false);
  $('.reflection-check input').click();
  async function save(name, label = '确认保存') {
    input('#reflection-question-title', name);
    action(label).click();
    await settle();
  }
  await save('怎么判断进步？');
  const original = state().questions[0].id;
  assert.deepEqual(changes[0], { type: 'create', title: '怎么判断进步？', sessions: [sourceIds[0]] });
  action('改写').click();
  await save('如何知道我读得更深？', '确认改写');
  assert.match($('.reflection-versions').textContent, /怎么判断进步.*如何知道我读得更深/);
  action('分出新问题').click();
  await save('重读有什么用？');
  const fork = state().questions[0].id;
  assert.deepEqual(changes[2].parents, [original]);
  assert.deepEqual(changes[2].sessions, []);
  assert.match($('#reflection-content').textContent, /分叉起点 · 第 2 版/);
  input('#reflection-content select', '1');
  action('建立关联').click();
  await settle();
  action('解除关联').click();
  await settle();
  assert.deepEqual(
    changes.slice(-2).map((c) => c.linked),
    [true, false],
  );
  input('#reflection-content select', '1');
  action('合并…').click();
  await save('重读怎样帮助理解？');
  const merged = state().questions[0].id;
  assert.deepEqual(changes.at(-1).parents, [fork, original]);
  $('.reflection-associations summary').click();
  $('.reflection-check input').click();
  action('更新关联').click();
  await settle();
  $('.reflection-associations summary').click();
  $('.reflection-check input').click();
  action('更新关联').click();
  await settle();
  assert.deepEqual(changes.at(-1), { type: 'sources', id: merged, sessions: [] });
  action('带着这个问题回顾').click();
  assert.equal($('#reflection-topic').value, '重读怎样帮助理解？');
  assert.equal(calls.length, 0);
  reflection.start = async (request) => {
    calls.push(request);
    return { note: '允许范围内没有命中。' };
  };
  input('#reflection-topic', '今天的问法');
  $('#reflection-start').click();
  await settle();
  assert.deepEqual(calls[0], {
    topic: '今天的问法',
    questionId: merged,
    mode: 'independent',
    ids: ['wenchuan'],
  });
  assert.match($('#reflection-status').textContent, /没有命中/);
  assert.equal(state().questions[0].title, '重读怎样帮助理解？');
});

test('037 AC-4/5/8 书旁入口与标记不触发发现，日常回看可逐场取舍，删除仅清理明选记录', async (t) => {
  const { $, all, input, action, openBook, session, review, offer, changes, calls, sends, removed, state } =
    await fixture(t);
  state().reviews.push(review);
  await openBook();
  $('#discussion-mark-later').click();
  await settle();
  assert.deepEqual(changes[0], { type: 'mark', session: session.id, marked: true });
  $('#discussion-reflection').click();
  await settle();
  assert.equal($('#reflection-dialog').open, true);
  assert.doesNotMatch($('#reflection-content').textContent, /只在原书旁出现/);
  $('[data-view="questions"]').click();
  action('新建长期问题').click();
  input('#reflection-question-title', '这是同一个问题吗？');
  $('.reflection-check input').click();
  action('确认保存').click();
  await settle();
  $('#reflection-close').click();
  assert.equal(calls.length, 0);
  assert.equal(sends.length, 0);
  input('#discussion-question', '现在再说呢？');
  $('#discussion-form').requestSubmit();
  await settle();
  const first = all('#recall-record input');
  first[0].click();
  first[2].click();
  $('.discussion-recall button.primary').click();
  await settle();
  assert.deepEqual(sends[1].options.recall, {
    token: offer.token,
    approved: true,
    selected: [offer.groups[0].id, offer.groups[2].id],
  });
  input('#discussion-question', '这次不用以前的了');
  $('#discussion-form').requestSubmit();
  await settle();
  $('#recall-record input').click();
  $('.discussion-recall button:nth-child(2)').click();
  await settle();
  assert.deepEqual(sends[3].options.recall, { token: offer.token, approved: false, selected: [] });
  $('#delete-discussion').click();
  assert.equal($('#confirm-delete-discussion').disabled, true);
  await settle();
  assert.match($('#reflection-impact').textContent, /以后再想.*这是同一个问题吗.*开放式思想回顾/s);
  assert.ok(all('#reflection-impact input').every((box) => !box.checked));
  $('#cancel-delete-discussion').click();
  assert.equal(removed.length, 0);
  $('#delete-discussion').click();
  await settle();
  all('#reflection-impact input')[1].click();
  $('#confirm-delete-discussion').click();
  await settle();
  assert.deepEqual(removed, [[session.id, { token: offer.token, questions: [], reviews: [review.id] }]]);
});

test('037 AC-8/9 失效回顾仅供本机核对，两类同步开关独立且须另行预览并确认实际文字', async (t) => {
  const { $, openPage, action, calls, state, review, changes, published, offer } = await fixture(t);
  state().reviews = [{ ...review, invalid: [review.sources[0].session] }];
  await openPage();
  $('[data-view="reviews"]').click();
  $('.reflection-entry').click();
  assert.match($('.reflection-references').textContent, /出处已失效/);
  assert.equal(action('挑一个方向继续想').disabled, true);
  assert.equal(action('留下长期问题…').disabled, true);
  assert.equal(calls.length, 0);
  $('[data-view="sync"]').click();
  assert.equal($('#reflection-preview').disabled, true);
  $('#reflection-sync-questions').click();
  assert.equal($('#reflection-preview').disabled, true);
  action('保存设置').click();
  await settle();
  assert.deepEqual(changes.at(-1), { type: 'settings', questions: true, reviews: false });
  $('#reflection-preview').click();
  await settle();
  assert.match($('.reflection-preview').textContent, /长期问题.*原始同步文字/s);
  assert.equal($('.reflection-preview img'), null);
  assert.equal($('#reflection-content').innerHTML.includes(offer.token), false);
  assert.equal(published.length, 0);
  const stale = $('#reflection-publish');
  action('返回设置').click();
  stale.click();
  assert.equal(published.length, 0);
  $('#reflection-sync-questions').click();
  $('#reflection-sync-reviews').click();
  action('保存设置').click();
  await settle();
  assert.deepEqual(changes.at(-1), { type: 'settings', questions: false, reviews: true });
  $('#reflection-preview').click();
  await settle();
  const approve = $('#reflection-publish');
  approve.click();
  approve.click();
  await settle();
  assert.deepEqual(published, [offer.token]);
});

test('037 AC-4/5/8 来源预览失败阻止删除，停止生成后保留原问题且不自动重发', async (t) => {
  const { $, input, openBook, reflection, removed, cancels } = await fixture(t);
  await openBook();
  reflection.impact = async () => {
    throw new Error('记录正在变化');
  };
  $('#delete-discussion').click();
  await settle();
  assert.match($('#delete-discussion-error').textContent, /正在变化/);
  assert.equal($('#confirm-delete-discussion').disabled, true);
  assert.deepEqual(removed, []);
  $('#cancel-delete-discussion').click();
  $('#discussion-reflection').click();
  await settle();
  input('#reflection-topic', '一段新的提问');
  $('#reflection-start').click();
  await settle();
  const pending = Promise.withResolvers();
  let starts = 0;
  reflection.start = () => {
    starts++;
    return pending.promise;
  };
  $('#reflection-offer input').click();
  $('#reflection-approve').click();
  $('#reflection-stop').click();
  await settle();
  assert.equal(cancels(), 1);
  pending.resolve({ note: '已停止本次回顾。' });
  await settle();
  assert.equal(starts, 1);
  assert.equal($('#reflection-topic').value, '一段新的提问');
  assert.equal($('#reflection-offer'), null);
});

test('037 AC-5/8 重开删除预览不接受迟到的旧选择，发言失败后仍可核对已落盘片段', async (t) => {
  const { $, openBook, review, reflection, state, removed, session } = await fixture(t);
  await openBook();
  const slow = Promise.withResolvers();
  const current = uuid();
  let requests = 0;
  reflection.impact = async () =>
    ++requests === 1 ? slow.promise : { token: current, marked: false, questions: [], reviews: [review] };
  $('#delete-discussion').click();
  $('#cancel-delete-discussion').click();
  $('#delete-discussion').click();
  await settle();
  slow.resolve({
    token: uuid(),
    marked: true,
    questions: [{ id: uuid(), title: '旧的待选清单' }],
    reviews: [],
  });
  await settle();
  assert.doesNotMatch($('#reflection-impact').textContent, /旧的待选清单/);
  $('#confirm-delete-discussion').click();
  await settle();
  assert.deepEqual(removed, [[session.id, { token: current, questions: [], reviews: [] }]]);
  $('#discussion-reflection').click();
  await settle();
  $('#reflection-start').click();
  await settle();
  reflection.start = async () => {
    state().reviews.push({ ...review, reply: '只留下这一句', state: 'failed' });
    throw new Error('本次回顾未完成');
  };
  $('#reflection-offer input').click();
  $('#reflection-approve').click();
  await settle();
  assert.match($('#reflection-status').textContent, /未完成/);
  $('[data-view="reviews"]').click();
  $('.reflection-entry').click();
  assert.match($('.reflection-reply').textContent, /只留下这一句/);
});
