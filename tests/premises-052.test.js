import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly, stream } from '../evals/companions/offline.js';

const offline = offlineOnly();
const { answerWithCitations } = await import('../src/main/ai/chains/cited-answer.ts');
const { prepareSpeech } = await import('../src/main/ai/chains/companion.ts');
const { roster } = await import('../src/main/ai/prompts/companions.ts');
const { noDiscussionTrace } = await import('../src/main/discussion-telemetry.ts');

async function replay(
  text,
  {
    question = '集中在周末排练，你怎么看？',
    selection = '每周排练一次。',
    cards = [],
    split = false,
    strict = false,
    prior = '',
  } = {},
) {
  const profile = roster[0];
  const evidence = cards.map((text, i) => ({ number: i + 1, text, kind: 'library', title: '合成材料' }));
  const turn = { question, reply: '', sources: [...evidence] };
  const frames = [];
  const decisions = [];
  const run = {
    turn,
    item: { id: 'test' },
    history: [],
    anchor: { scope: 'selection', text: selection },
    companions: { profiles: [profile], roster, suggest: false },
    retrievalPlan: strict
      ? { scope: 'current', goal: 'fact', queries: [{ localQuery: question }] }
      : { scope: 'current', discussion: 'reflect', queries: [] },
    tracing: noDiscussionTrace,
    signal: new AbortController().signal,
    async publish() {
      frames.push(turn.reply);
    },
    observeParagraph(event) {
      decisions.push(event.reason);
    },
  };
  const messages = [
    { role: 'system', content: '合成题' },
    ...(prior
      ? [
          { role: 'user', content: JSON.stringify({ round: 1, question: prior }) },
          { role: 'assistant', content: [{ type: 'text', text: '记录收到。' }] },
        ]
      : []),
    { role: 'user', content: JSON.stringify({ question, selection, evidence }) },
  ];
  const { answer, output } = await prepareSpeech(
    run,
    { messages },
    profile,
    { phase: 'first' },
    [],
    false,
    !cards.length,
  );
  let calls = 0;
  await offline.withReceiver(
    () => {
      calls++;
      if (!split) return stream(text);
      const pieces = Array.from(text, (content, i) => {
        const choice = { delta: { content }, finish_reason: i === text.length - 1 ? 'stop' : null };
        return 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n';
      });
      return new Response(pieces.join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    () => answerWithCitations(run, answer, evidence, 'answer', '', output),
  );
  assert.equal(offline.blocked, 0);
  assert.equal(calls, 1);
  return { frames, decisions, status: output.outcome().status, reply: turn.reply };
}

test('052 AC-5 不能替读者编排时长和比例，拆成单字分片也只发布可独立成立的判断', async () => {
  const text = [
    '【推论】我觉得连续性重要，周末那两个小时多半有一半花在恢复上。',
    '【假设】你每周要排练１２０分钟。',
    '【追问】你这两小时是否一直在排同一段？',
    '【推论】我在意能否记住上次卡在哪里，间隔会影响衔接。',
  ].join('\r\n\r\n');
  const result = await replay(text);
  assert.deepEqual(result.decisions, [
    'unsupported_number',
    'unsupported_number',
    'unsupported_number',
    'accepted',
  ]);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.frames, ['我在意能否记住上次卡在哪里，间隔会影响衔接。']);
  assert.deepEqual(await replay(text, { split: true }), result);
});

test('052 AC-5 逐个核对时长与占比，仅接受本轮材料或明确假设，不能借同号以外的数字', async () => {
  const selection = '周六排练两个小时。';
  for (const detail of ['一半', '三分之一', '五成', '1/3']) {
    const result = await replay('【推论】每次排练两个小时，有' + detail + '用来热身。', { selection });
    assert.deepEqual(result.frames, []);
    assert.equal(result.status, 'blocked');
  }
  const cards = [selection, '大班的排练有一半用来热身。'];
  for (const text of ['【推论】小班有一半用来热身。[本轮1]', '【推论】每次花2分钟，时间太短。[本轮1]']) {
    assert.deepEqual((await replay(text, { cards })).frames, []);
  }
  for (const [text, context] of [
    ['【推论】我担心每次排练两个小时会疲惫。', { selection }],
    ['【事实】每次排练两个小时。[本轮1]\n\n【推论】我担心会疲惫。', { cards }],
    ['【事实】大班排练有一半用来热身。[本轮2]\n\n【推论】我觉得该精简。', { cards }],
    ['【推论】我觉得两小时可以拆开用。', { question: '若我周六有两小时，你怎么看？' }],
    ['【假设】假如每次留半小时热身，合奏就要缩短。', {}],
    ['【推论】如果每次只有20分钟，我会先排难点。', {}],
    ['【推论】我建议先试着每天排练十分钟，再看效果。', {}],
    ['【推论】假如你每次只有十分钟，我会先练卡住的地方。', {}],
  ]) {
    assert.equal((await replay(text, context)).status, 'delivered', text);
  }
  for (const [text, given] of [
    ['【推论】隔六天回来又要重新热身。', '每周练琴一次。'],
    ['【推论】只用了２小时，太短了。', '练习累计12小时。'],
    ['【追问】你那二十分钟里会做哪些练习？', '练习时长没有规定。'],
    ['【假设】如果你想提前休息，你那两小时怎么办？', '周末练琴。'],
    ['【推论】大家都练习半个钟头。', '周末练琴。'],
  ]) {
    assert.deepEqual((await replay(text, { selection: given })).frames, [], text);
  }
  const extra = await replay('【假设】如果周六可以合奏，大家会更有动力。你那两个小时里就会多半小时排练。');
  assert.equal(extra.status, 'blocked');
});

test('052 AC-5 扣下失效前提后检查指代，仍可交付独立追问', async () => {
  const independent = '你最想从排练中得到什么？';
  const text = [
    '【事实】合奏有两类目的。',
    '【推论】**这两种目的**会改变练法。',
    '【追问】你更喜欢前者还是后者？',
    '【推论】我认为，这两个选择各有代价。',
    '【追问】' + independent,
  ].join('\n\n');
  const result = await replay(text, { question: '请反问我。', split: true });
  assert.deepEqual(result.decisions, [
    'missing_citation',
    'dependent_claim',
    'dependent_claim',
    'dependent_claim',
    'accepted',
  ]);
  assert.deepEqual(result.frames, [independent]);
  const intact = await replay('【推论】合奏可以为了交友，也可以为了演出。这两种目的会改变练法。');
  assert.equal(intact.status, 'delivered');
});

test('052 AC-5 允许同卡明确时差和余量，反向、拼接和多算不能通过', async () => {
  const schedule = '可用40分钟。第一项耗时13分钟，第二项耗时19分钟。';
  const clock = '调整前12:17，调整后11:55。';
  for (const [summary, card, expected] of [
    ['提前22分钟。', clock, true],
    ['共计32分钟，40分钟余8分钟。', schedule, true],
    ['共计30分钟，40分钟余8分钟。', schedule, false],
    ['共计32分钟。', '周三排练40分钟，周四排练13分钟，周五排练19分钟。', false],
    ['共计32分钟，40分钟余7分钟。', schedule, false],
    ['另需20分钟。', clock, false],
    ['推迟22分钟。', clock, false],
    ['提前12分钟。', clock, false],
    ['余8分钟。第一项13分钟，第二项19分钟。', schedule, true],
    ['差8分钟。第一项13分钟，第二项19分钟。', schedule, false],
    ['余8分钟。第一项13分钟，第二项13分钟。', schedule, false],
    ['提前22分钟。', '只有12:17一个时间。', false],
  ]) {
    const result = await replay('【事实】' + summary + '[本轮1]', {
      cards: [card, '补充记录在11:55。'],
      strict: true,
      question: '请核对原文。',
    });
    assert.equal(result.frames.length, expected ? 1 : 0, summary);
  }
});

test('052 AC-5 数量支持的过半比较可以保留，但不同单位、错误算式或不存在的总数不行', async () => {
  const selection = '会场共有三十人，十六人已举手。';
  for (const [summary, expected] of [
    ['全场三十人，举手的有十六人，超过全场一半。', true],
    ['全场三十人，举手的有十四人，超过全场一半。', false],
    ['全场三十人，举手的有十七人，超过全场一半。', false],
    ['全场三十人，有十六张票，超过全场一半。', false],
    ['全场四十人，举手的有二十三人，超过全场一半。', false],
  ]) {
    const result = await replay('【推论】' + summary, { selection });
    assert.equal(result.frames.length, expected ? 1 : 0, summary);
  }
});

test('052 AC-5 仅在读者明确补充不重复的新增数量时接受更新后的过半比较', async () => {
  const selection = '共四十户。十八户选择春季。';
  const text = '【推论】全部四十户，选择春季的有二十二户，超过总数一半。';
  for (const [prior, expected] of [
    ['新增四户，全部选择春季，和先前的不重复。', true],
    ['新增五户，全部选择春季，和先前的不重复。', false],
    ['新增四户，可能重复。', false],
    ['新增四户，全部反对，和先前的不重复。', false],
    ['', false],
  ]) {
    const result = await replay(text, { selection, prior });
    assert.equal(result.frames.length, expected ? 1 : 0, prior);
  }
});

test('052 AC-5 无关的有效引用不会恢复先前被拒的指代', async () => {
  const result = await replay(
    '【事实】存在两类目的。\n\n【事实】所有在场的人都能投票。[本轮1]\n\n【推论】这两种目的会改变选择。',
    { cards: ['所有在场的人都能投票。'] },
  );
  assert.deepEqual(result.decisions, ['missing_citation', 'accepted', 'dependent_claim']);
  assert.deepEqual(result.frames, ['所有在场的人都能投票。[1]']);
});

test('052 AC-5 合计时长只用同一来源、相同方向与单位的明确分项', async () => {
  const savings = '第一段少花三分钟。第二段也少花四分钟。';
  for (const [claim, cards, expected] of [
    ['合计节省了七分钟。', [savings], true],
    ['合计节省了八分钟。', [savings], false],
    ['合计增加了七分钟。', [savings], false],
    ['合计节省了七分钟。', ['甲少花三分钟。乙多花四分钟。'], false],
    ['合计节省了七分钟。', ['甲少花三分钟。乙少花四小时。'], false],
    ['合计节省了七分钟。', ['甲少花三分钟。', '乙少花四分钟。'], false],
    ['合计多用了四小时。', ['甲多用一小时。乙多用三小时。', '另一项时长未列出。'], true],
    ['合计多用了四小时。', ['甲多用一小时。乙并没有多用三小时。'], false],
  ]) {
    const markers = cards.map((_, i) => '[本轮' + (i + 1) + ']').join('');
    const result = await replay('【事实】' + claim + markers, {
      cards,
      strict: true,
      question: '请核对时长。',
    });
    assert.equal(result.frames.length, expected ? 1 : 0, claim);
  }
});
