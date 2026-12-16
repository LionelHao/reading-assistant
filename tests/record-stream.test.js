import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';

const offline = offlineOnly();
const { prepareSpeech } = await import('../src/main/ai/chains/companion.ts');
const { answerWithCitations } = await import('../src/main/ai/chains/cited-answer.ts');
const { noDiscussionTrace } = await import('../src/main/discussion-telemetry.ts');
const { roster } = await import('../src/main/ai/prompts/index.ts');
const { harness } = await import('../evals/companions/host.js');

const first = { id: 'a', kind: 'fact', text: '露台在周末开放。', sources: ['[本轮1]'], aspect: 1 };
const idea = { id: 'b', kind: 'judgment', text: '开放时间可以印在入口的地图上。', dependsOn: ['a'] };
const source = {
  number: 1,
  kind: 'library',
  document: 'a',
  page: 5,
  title: '参观手册',
  text: '露台在周末开放。',
};
const query = { aspect: '露台开放', localQuery: '露台 开放' };
const body = (rows) => rows.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n');
function stream(text, stop = 'stop') {
  const data = Array.from(text)
    .map(
      (content, i) =>
        'data: ' +
        JSON.stringify({
          choices: [{ delta: { content }, finish_reason: i === text.length - 1 ? stop : null }],
        }) +
        '\n\n',
    )
    .join('');
  return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}
async function verify(
  rows,
  { goal = 'fact', stop = 'stop', cancel = false, web = false, groups = false, change = false } = {},
) {
  const profile = roster[0];
  const evidence = [{ ...source, kind: web ? 'web' : 'library', text: source.text + '没给模型的原文。' }];
  if (groups) evidence.push({ ...source, number: 2, title: '另一份', text: '投票须登记。' });
  const aspectEvidence = [{ aspect: query.aspect, sources: [1] }];
  if (groups) aspectEvidence.push({ aspect: '投票', sources: [2] });
  const turn = { question: '查查开放时间。', reply: '', sources: web ? [] : structuredClone(evidence) };
  const controller = new AbortController();
  const frames = [];
  const reasons = [];
  const run = {
    turn,
    item: { id: 'reader' },
    history: [],
    anchor: { text: '', page: null, scope: 'document' },
    retrievalPlan: {
      scope: 'other',
      goal,
      task: { operation: 'search', selection: 'none', requiresJudgment: goal === 'mixed' },
      queries: [query],
    },
    companions: {
      profiles: [profile],
      roster,
      suggest: false,
      preferences: { sources: { shelf: true, current: true } },
    },
    tracing: noDiscussionTrace,
    signal: controller.signal,
    observeParagraph: ({ reason }) => reasons.push(reason),
    publish: async () => {
      frames.push(turn.reply);
      if (cancel) controller.abort();
    },
  };
  const request = {
    messages: [
      { role: 'system', content: '合成记录' },
      { role: 'assistant', content: [{ type: 'text', text: '旧发言〔旧引1〕' }] },
      {
        role: 'user',
        content: JSON.stringify({
          question: turn.question,
          evidence: evidence.map((s, i) => (i ? s : { ...s, text: source.text })),
          aspectEvidence,
        }),
      },
    ],
  };
  const { answer, output } = await prepareSpeech(
    run,
    request,
    profile,
    { phase: 'first' },
    [],
    web,
    false,
    evidence,
  );
  let calls = 0;
  const result = offline.withReceiver(
    (messages) => {
      calls++;
      assert.match(messages[0].content, /每行只写一个完整的 JSON 对象/u);
      if (change) turn.sources[0].page = 111;
      return stream(body(rows), stop);
    },
    () => answerWithCitations(run, answer, evidence, web ? 'web_answer' : 'answer', '', output),
  );
  if (cancel) await assert.rejects(result);
  else await result;
  assert.equal(calls, 1);
  assert.equal(offline.blocked, 0);
  assert.doesNotMatch(
    JSON.stringify([...frames, turn.reply]),
    /kind|dependsOn|本轮|旧引|伪引|看不到|没给模型/u,
  );
  return { turn, outcome: output.outcome(), frames, reasons };
}
test('059 AC-3/4 单字流只发布完整已核验项，判断使用声明的前提', async () => {
  const r = await verify([first, idea], { goal: 'mixed' });
  assert.equal(r.outcome.status, 'delivered');
  assert.deepEqual(r.frames, [first.text + '[1]', first.text + '[1]\n\n' + idea.text]);
  assert.deepEqual(r.reasons, ['accepted', 'accepted']);
});
test('059 AC-4 截断、取消仅保留已校验的独立内容，不把草稿降级为普通文本', async () => {
  const r = await verify([first, '{"id":"c","kind":"fact","text":"看不到'], { stop: 'length' });
  assert.equal(r.outcome.status, 'partial');
  assert.equal(r.turn.reply, first.text + '[1]');
  assert.ok(r.reasons.includes('incomplete'));
  const cancelled = await verify([first, idea], { goal: 'mixed', cancel: true });
  assert.deepEqual(cancelled.frames, [first.text + '[1]']);
  for (const bad of ['看不到 [本轮1]', '{"id":"c","kind":"judgment","text":"看不到"']) {
    const failure = await verify([bad]);
    assert.equal(failure.turn.reply, '');
    assert.equal(failure.outcome.status, 'blocked');
    assert.match(failure.turn.searchNote, /格式/u);
  }
});
test('059 AC-3 宿主验证可见摘录、历史编号、要点与卡片版本，拒绝后续依赖', async () => {
  for (const patch of [
    { sources: ['[1]'] },
    { sources: ['[本轮9]'] },
    { kind: 'quote', text: '没给模型的原文。' },
    { text: '伪引“开放到深夜”' },
    { text: '开放时间为两小时。' },
    { aspect: 2 },
  ]) {
    const r = await verify([{ ...first, ...patch }, idea], { groups: true, goal: 'mixed' });
    assert.equal(r.outcome.status, 'blocked');
    assert.deepEqual(r.frames, []);
    assert.ok(r.reasons.includes('dependent_claim'));
  }
  const conflict = await verify([first], { change: true });
  assert.equal(conflict.outcome.status, 'blocked');
  assert.deepEqual(conflict.reasons, ['source_mismatch']);
});
test('059 AC-3/4 网页只保存已核验的原始卡片，缺项不能用独立判断代替', async () => {
  const wrong = await verify([{ ...first, kind: 'quote', text: '伪引' }], { web: true });
  assert.deepEqual(wrong.turn.sources, []);
  const right = await verify([first], { web: true });
  assert.equal(right.turn.sources[0].number, 1);
  assert.equal(right.turn.reply, first.text + '[1]');
  const incomplete = await verify([first, idea], { groups: true, goal: 'mixed' });
  assert.equal(incomplete.outcome.status, 'missing_verification');
  const gap = await verify([first, { id: 'g', kind: 'gap', aspect: 2 }, idea], {
    groups: true,
    goal: 'mixed',
  });
  assert.equal(gap.outcome.status, 'partial');
  assert.match(gap.turn.reply, /缺少/u);
});
test('059 AC-4 交叉讨论每位伙伴有独立依赖记录，使用同一计划，原始输出不出现在后续请求', async () => {
  const h = harness({ id: 'exchange', actors: ['博远', '知行'], mode: '交叉', steps: ['如何取舍？'] });
  h.plan = {
    scope: 'current',
    goal: 'opinion',
    task: { operation: 'direct', selection: 'none' },
    queries: [],
  };
  for (const text of ['先明确目标。', '先看看代价。', '目标可以分阶段确定。', '我赞成，但要有可操作的边界。'])
    h.replies.push(body([{ id: 'j', kind: 'judgment', text }]));
  await h.start('');
  const session = await offline.withReceiver(h.receive, () => h.ask());
  const turn = session.turns.at(-1);
  assert.equal(turn.state, 'complete', turn.error);
  assert.equal(h.plans.length, 1);
  assert.equal(h.requests.length, 4);
  assert.equal(turn.speeches.length, 4);
  for (const [i, request] of h.requests.entries()) {
    const msg = JSON.parse(request.at(-1).content);
    if (i < 2) assert.equal(msg.firstRound, undefined);
    else {
      assert.equal(msg.firstRound.length, 2);
      assert.doesNotMatch(JSON.stringify(msg.firstRound), /judgment|dependsOn/u);
    }
  }
  assert.equal(h.queued.length, 1);
});
test('059 AC-3 引述和书名依照本轮已通过的前提核对，复述事实不充当判断', async () => {
  for (const [text, reason] of [
    ['原文里的“周二禁止开放”值得质疑。', 'unsupported_quote'],
    ['我会先读《另一份》，再决定具体安排。', 'source_mismatch'],
    ['露台 在周末开放。', 'not_judgment'],
  ]) {
    const r = await verify([first, { ...idea, text }], { goal: 'mixed' });
    assert.deepEqual(r.reasons, ['accepted', reason]);
    assert.equal(r.turn.reply, first.text + '[1]');
    assert.equal(r.outcome.status, 'missing_judgment');
  }
  const text = '我会先读《参观手册》，再决定具体安排。';
  const r = await verify([first, { ...idea, text }], { goal: 'mixed' });
  assert.equal(r.outcome.status, 'delivered');
  assert.ok(r.turn.reply.endsWith(text));
});

test('059 AC-3/4 查证不遗漏分项，独立缺证不会被后续误引吞掉', async () => {
  for (const goal of ['fact', 'explain']) {
    const r = await verify([first], { goal, groups: true });
    assert.equal(r.outcome.status, 'missing_verification');
    assert.match(r.turn.searchNote, /核对项/u);
    assert.equal(r.turn.reply, first.text + '[1]');
  }
  const r = await verify([
    { id: 'g', kind: 'gap' },
    { ...first, kind: 'quote', text: '伪引' },
  ]);
  assert.equal(r.outcome.status, 'gap');
  assert.match(r.turn.reply, /不足/u);
  assert.match(r.turn.searchNote, /省略/u);
  assert.deepEqual(r.reasons, ['gap', 'unsupported_quote']);
  const partiallyChecked = await verify([{ id: 'g', kind: 'gap', aspect: 1 }], { groups: true });
  assert.equal(partiallyChecked.outcome.status, 'missing_verification');
  assert.match(partiallyChecked.turn.searchNote, /第 2 个核对项/u);
  const allGaps = await verify(
    [
      { id: 'g', kind: 'gap', aspect: 1 },
      { id: 'h', kind: 'gap', aspect: 2 },
    ],
    { groups: true },
  );
  assert.equal(allGaps.outcome.status, 'gap');
});
