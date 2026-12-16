import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly, stream } from '../evals/companions/offline.js';

const offline = offlineOnly();
const { planRetrievalIntent } = await import('../src/main/ai/chains/retrieval-intent.ts');
const { interpretQuestion, permitsDiscussion, retrievalBounds } =
  await import('../src/main/ai/graphs/intent-policy.ts');
const { answerPolicy, evidencePlan } = await import('../src/main/ai/graphs/answer-policy.ts');
const { routeQuestion } = await import('../src/main/ai/graphs/routing.ts');
const { prepareDesktop } = await import('../src/main/ai/graphs/context.ts');
const { noDiscussionTrace } = await import('../src/main/discussion-telemetry.ts');

const selected = { scope: 'selection', goal: 'discussion', discussion: 'reflect', queries: [] };
const query = { aspect: '参与意愿', localQuery: '活动奖励 参与意愿' };
const confused = { scope: 'current', goal: 'explore', discussion: 'explore', queries: [query] };
const invite = '参与有奖就能让大家坚持读书吗？你怎么看？';

function fixture(question) {
  return {
    item: { id: 'story', title: '活动安排' },
    anchor: { scope: 'selection', text: '每周轮换主持人。' },
    turn: { question, state: 'streaming', reply: '', sources: [] },
    companions: { profiles: [], preferences: { sources: { current: true, shelf: true } } },
    history: [{ question: '上次请假', reply: '先旁听', state: 'complete', sources: [] }],
    tracing: noDiscussionTrace,
    signal: new AbortController().signal,
    progress() {},
    planIntent: planRetrievalIntent,
  };
}

async function plan(run, proposal) {
  let input;
  const applied = await offline.withReceiver(
    (messages) => {
      assert.equal(input, undefined, '不得重发规划');
      const system = messages[0].content;
      assert.match(system, /"scope":"selection","goal":"discussion","discussion":"reflect","queries":\[\]/u);
      assert.match(system, /"goal":"discussion","discussion":"explore","queries":\[\{/u);
      input = JSON.parse(messages.at(-1).content);
      return stream(JSON.stringify(proposal));
    },
    () => interpretQuestion(run),
  );
  Object.assign(run, applied);
  assert.equal(offline.blocked, 0);
  return input;
}

test('052 AC-1 限定选段的同义邀请用同一信号接受直答并要求交付判断', async () => {
  for (const ask of [
    '说说你的想法',
    '谈谈你的看法',
    '聊聊你的观点',
    '您的意见是什么',
    '你怎么想',
    '您认为呢',
    '我想听听你对轮值的想法',
    '分享一下你的见解',
  ]) {
    for (const end of ['', '。', '？']) {
      const run = fixture('仅根据这处划线，' + ask + end);
      const input = await plan(run, selected);
      assert.equal(input.bounds.omitHistory, true);
      assert.equal(input.history, undefined);
      assert.equal(input.selection, run.anchor.text);
      assert.equal(run.retrievalPlan.discussion, 'reflect');
      assert.equal(answerPolicy(run).requiresJudgment, true, run.turn.question);
      assert.equal(evidencePlan(run), 'selection');
      assert.equal(run.webIntent.kind, 'none');
    }
  }
  const run = fixture('只看选区，谈谈你的判断。');
  await plan(run, selected);
  assert.equal(answerPolicy(run).requiresJudgment, true);
});

test('052 AC-1 标点、引文、否定和作者看法不能打开选段直答', async () => {
  for (const ask of [
    '主持人周几轮换',
    '作者有什么看法',
    '作者的想法是什么',
    '别说你的想法',
    '不要谈你的看法',
    '不要反问我',
    '请核实作者的观点',
    '“谈谈你的看法”',
    '请核对日期再谈谈看法',
    '解释这句，再谈谈你的想法',
  ]) {
    for (const end of ['。', '？']) {
      const run = fixture('只看这句，' + ask + end);
      assert.equal(permitsDiscussion(run, retrievalBounds(run)), false, run.turn.question);
      await assert.rejects(plan(run, selected), /规划格式无效/u);
      if (!ask.includes('再')) {
        run.retrievalPlan = {
          scope: 'selection',
          goal: 'discussion',
          discussion: 'explore',
          queries: [query],
        };
        assert.equal(answerPolicy(run).reasoning, false, run.turn.question);
      }
    }
  }
  const empty = fixture('只看这段，说说想法。');
  empty.anchor.text = '';
  assert.equal(await plan(empty, selected), undefined);
  assert.match(empty.retrievalPlan.clarification, /请先选中/u);
});

test('052 AC-2 仅修复明确邀请且讨论方式、来源与查询均一致的重复字段', async () => {
  const run = fixture(invite);
  await plan(run, confused);
  assert.deepEqual(run.retrievalPlan, { ...confused, goal: 'discussion' });
  assert.equal(answerPolicy(run).requiresJudgment, true);
  assert.equal(evidencePlan(run), 'local');
  assert.equal(run.webIntent.kind, 'none');
  const calls = [];
  run.library = {};
  run.publish = async () => {};
  run.shelf = {
    search: async (term) => {
      calls.push(term);
      return [];
    },
  };
  const route = await routeQuestion(run);
  assert.equal(route.route, 'current_document');
  await prepareDesktop(run, route);
  assert.deepEqual(calls, [query.localQuery]);
  const direct = fixture('只看这句，说说你的想法。');
  await plan(direct, { ...selected, goal: 'reflect' });
  assert.deepEqual(direct.retrievalPlan, selected);
});

test('052 AC-2 格式兼容不改写冲突的计划或扩展权限', async () => {
  for (const patch of [
    { discussion: 'reflect' },
    { discussion: undefined },
    { clarification: '需要澄清吗？' },
    { queries: [] },
    { queries: [{ ...query, webQuery: query.localQuery }] },
    { queries: [{ ...query, localQuery: ' ' }] },
    { scope: 'all' },
    { extra: 'ignore' },
    { goal: 'guess' },
  ])
    await assert.rejects(plan(fixture(invite), { ...confused, ...patch }), /规划格式无效/u);
  for (const question of [
    '只看这段，你怎么看？',
    '本书哪页提到参与奖？',
    '先查资料再说说你的想法。',
    '不要说你的想法。',
    '“你怎么看？”',
  ]) {
    await assert.rejects(plan(fixture(question), confused), /规划格式无效/u);
  }
});

test('052 AC-1 询问材料能否支持推断可以讨论边界，具体事实查验仍走证据路径', async () => {
  for (const ask of ['你能断定吗', '能否确定', '可以推断吗', '能不能判断']) {
    for (const end of ['。', '？']) {
      const run = fixture('关于他拒绝的动机，只看这段，' + ask + end);
      const input = await plan(run, selected);
      assert.equal(input.history, undefined);
      assert.equal(answerPolicy(run).reasoning, true);
      assert.equal(run.retrievalPlan.discussion, 'reflect');
    }
  }
  for (const ask of [
    '能否确定作者写了什么',
    '你能确定谁主持吗',
    '能不能判断是周几',
    '请核实这个原因，能确定吗',
  ]) {
    await assert.rejects(plan(fixture('只看这段，' + ask), selected), /规划格式无效/u);
  }
});
