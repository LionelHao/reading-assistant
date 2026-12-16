import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';
import { cards } from '../evals/delivery/cases.js';

const offline = offlineOnly();
const { execute } = await import('../evals/delivery/run.js');
const idea = '【推论】我倾向允许委托，因为缺席者也会受影响。';
const fact = '【事实】所有在场的人都能投票。[本轮1]';
const missing = '【事实】所有在场的人都能投票。';
const valid = fact + '\n\n' + idea;
const bad = missing + '\n\n' + idea;
const retained = '我倾向允许委托';
const failure = { state: 'failed', must: [retained], ban: ['所有在场的人'] };
const success = { state: 'complete', must: ['所有在场的人', retained], source: 'selection' };

test('052 AC-1 选段提取误标为解释或探索时仍只交付有出处的答案，下一轮可切回判断', async () => {
  for (const [id, proposal, goal, answer] of [
    ['A02', { goal: 'explain' }, 'explain', '【事实】工作坊每次都交换草稿。[本轮1]'],
    ['C01', { goal: 'discussion', discussion: 'explore' }, 'fact', '【事实】图书角轮流选书。[本轮1]'],
  ]) {
    const card = structuredClone(cards.find((row) => row.id === id));
    const [step] = card.script;
    Object.assign(step.plan, proposal);
    step.outputs = ['【推论】我认为应该改为抽签，因为这样可以避免争执。\n\n' + answer];
    step.split = 'characters';
    card.expect[0].ban = ['抽签'];
    const { evidence, checks } = await execute(card, offline);
    assert.deepEqual(checks.filter((c) => !['pass', 'na'].includes(c.status)), []);
    assert.deepEqual(
      evidence.units.filter((u) => u.round === 1).map((u) => u.reason),
      ['missing_citation', 'accepted'],
    );
    assert.deepEqual(
      evidence.plan.filter((p) => p.answerGoal).map((p) => p.answerGoal),
      id === 'A02' ? [goal] : [goal, 'discussion'],
    );
    assert.ok(!JSON.stringify(evidence.visible).includes('抽签'));
    assert.equal(offline.blocked, 0);
  }
});

async function play(rounds, team = false) {
  const card = structuredClone(cards.find((row) => row.id === 'D01'));
  if (team) Object.assign(card, { actors: ['博远', '明辨'], mode: '交叉' });
  const [step] = card.script;
  card.script = rounds.map(({ outputs, retry }) => ({
    ...step,
    plan: { ...step.plan, goal: 'mixed' },
    outputs,
    retry,
    split: 'characters',
  }));
  card.steps = card.script.map(({ question }) => question);
  card.expect = rounds.map(({ expect }) => expect);
  const { evidence, checks } = await execute(card, offline);
  for (const check of checks) {
    if (!['na', 'pass'].includes(check.status)) assert.fail(JSON.stringify(check));
  }
  assert.equal(offline.blocked, 0);
  return evidence;
}

test('052 AC-4 漏核对保留判断，只有读者重试才再规划发言，原失败轮不归档', async () => {
  const { terminal, tools, input } = await play([
    { outputs: [bad], expect: failure },
    { outputs: [valid], retry: true, expect: { ...success, retry: true } },
  ]);
  assert.equal(terminal[0].counters[0].missingVerificationCount, 1);
  assert.equal(terminal[1].counters[0].missingVerificationCount, 0);
  assert.match(terminal[0].error, /核对/u);
  assert.ok(!tools.some((item) => item.round === 1));
  assert.equal(terminal[1].retryOfPrior, true);
  assert.equal(input.length, 4);
  assert.doesNotMatch(JSON.stringify(input), /我倾向允许委托/u);
});

test('052 AC-4 只有观点、引用空壳、引用追问和假设不能算已交付核对', async () => {
  for (const prefix of [
    '',
    '【事实】[本轮1]',
    '我认为这样很合适。[本轮1]',
    '【事实】参见[本轮1]。',
    '【追问】是否要听取意见？[本轮1]',
    '【假设】若在场就够了呢？[本轮1]',
  ]) {
    const { terminal } = await play([
      {
        outputs: [prefix + '\n\n' + idea],
        expect: { ...failure, ban: [...failure.ban, '是否要听取意见', '若在场', '[1]'] },
      },
    ]);
    assert.equal(terminal[0].counters[0].missingVerificationCount, 1);
  }
});

test('052 AC-4 混合请求缺一方核对时仍完成另一位独答，停止互评', async () => {
  const { terminal, input } = await play(
    [
      {
        outputs: [bad, valid],
        expect: { ...success, state: 'failed', states: ['failed', 'complete'] },
      },
    ],
    true,
  );
  assert.equal(input.length, 3);
  assert.deepEqual(
    terminal[0].counters.map((c) => c.missingVerificationCount),
    [1, 0],
  );
});
