import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';

const offline = offlineOnly();
const { answerWithCitations } = await import('../src/main/ai/chains/cited-answer.ts');
const { prepareSpeech } = await import('../src/main/ai/chains/companion.ts');
const { roster } = await import('../src/main/ai/prompts/companions.ts');
const { noDiscussionTrace } = await import('../src/main/discussion-telemetry.ts');

// The history already passed the authorization and projection steps. Its first
// card can have the same number as a different source in the current request.
async function runUnits(
  text,
  {
    reasoning = true,
    web = false,
    limited = false,
    stop = 'stop',
    split = false,
    evidence = [],
    stale = false,
    mixed = false,
    aspectEvidence,
  } = {},
) {
  const profile = roster[0];
  const question = web
    ? '联网搜索一下，结合网上的一些资料，看看这段材料是否属实，可信度有多少'
    : (limited ? '只看这段，' : '') + (reasoning ? '你怎么看？' : '请核对原文。');
  const turn = { question, reply: '', sources: evidence.filter((e) => e.kind !== 'web') };
  const events = [];
  const notices = [];
  const run = {
    turn,
    item: { id: 'test' },
    ...(web && { webIntent: { kind: 'search', onlyWeb: false } }),
    history: [],
    anchor: { scope: 'selection', text: web ? evidence[0].text : '讨论后举手。' },
    companions: { profiles: [profile], roster, suggest: false },
    retrievalPlan: {
      scope: 'current',
      queries: [],
      ...(reasoning && { discussion: 'reflect' }),
      ...(mixed && { goal: 'mixed' }),
    },
    tracing: noDiscussionTrace,
    signal: new AbortController().signal,
    async publish() {
      notices.push(turn.reply);
    },
    observeParagraph(event) {
      events.push(event.reason);
    },
  };
  const messages = [
    {
      role: 'system',
      content: web
        ? (await import('../src/main/ai/prompts/index.ts')).prompt('discussion.web_answer')
        : '合成题',
    },
  ];
  if (stale)
    messages.push({ role: 'assistant', content: [{ type: 'text', text: '上次讨论提过举手〔旧引1〕。' }] });
  messages.push({ role: 'user', content: JSON.stringify({ question, evidence, aspectEvidence }) });
  const { answer, output } = await prepareSpeech(
    run,
    { messages },
    profile,
    { phase: 'first' },
    [],
    web,
    !evidence.length,
    evidence,
  );
  if (web) {
    assert.match(answer.messages[0].content, /直接引语须逐字/);
    assert.match(answer.messages[0].content, /概括和评价用自己的话表达，不加引号/);
    assert.match(answer.messages[0].content, /\[本轮1\]/u);
  }
  const outcomes = [];
  const policy = {
    ...output,
    finish(outcome) {
      output.finish(outcome);
      outcomes.push(outcome);
    },
  };
  let calls = 0;
  await offline.withReceiver(
    () => {
      calls++;
      const pieces = split ? Array.from(text) : [text];
      const body = pieces
        .map((content, i) => {
          const choice = { delta: { content }, finish_reason: i === pieces.length - 1 ? stop : null };
          return 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n';
        })
        .join('');
      return new Response(body + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
    () => answerWithCitations(run, answer, evidence, web ? 'web_answer' : 'answer', '', policy),
  );
  assert.equal(offline.blocked, 0);
  assert.equal(calls, Number(Boolean(evidence.length || output.allowEmptyEvidence)));
  const { reply, sources, searchNote } = turn;
  return { reply, sources, searchNote, notices, events, outcomes, outcome: outcomes[0] };
}

test('050 AC-4 一条混合发言保留独立见解、理由和追问，每字切片不改变决定', async () => {
  const content = [
    '我觉得全员举手不一定公平。',
    '【推论】假如发起人先表态，其他人可能不敢反对。资料也提到应当全员表决 [1]。',
    '【追问】你希望每个人都先说出看法吗？这两种做法可能有区别。',
  ].join('\r\n\r\n');
  const base = await runUnits(content, { stale: true });
  assert.match(base.reply, /我觉得全员举手/u);
  assert.match(base.reply, /假如发起人先表态/u);
  assert.match(base.reply, /你希望每个人都先说出看法吗？/u);
  assert.doesNotMatch(base.notices.join(''), /资料|表决|\[1\]|【/u);
  assert.equal(base.outcomes.length, 1);
  assert.equal(base.outcome.status, 'partial');
  assert.equal(base.outcome.stale, 1);
  assert.ok(base.outcome.recovered > 0);
  const split = await runUnits(content, { stale: true, split: true });
  assert.deepEqual(split, base);
});

const evidence = [{ number: 1, kind: 'library', title: '合成材料', text: '讨论后举手。' }];

test('050 AC-4 旧号与新号同形时全角旧号整段失效，拒绝依赖坏前提的结论', async () => {
  const content = [
    '【事实】只有组长可以投票。［１］',
    '【推论】据此我会让组长直接决定。',
    '【假设】如果所有人都能改票，当场举手未必看得出犹豫。',
    '【事实】讨论后举手。[本轮1]',
  ].join('');
  const { notices, sources, events, outcome } = await runUnits(content, {
    stale: true,
    evidence,
    split: true,
  });
  assert.deepEqual(events, ['stale_citation', 'dependent_claim', 'accepted', 'accepted']);
  assert.doesNotMatch(notices.join(''), /组长|本轮1|［１］/u);
  assert.match(notices.at(-1), /讨论后举手。\[1\]/u);
  assert.deepEqual(sources, evidence);
  assert.deepEqual(outcome, {
    accepted: 2,
    rejected: 2,
    judgments: 1,
    recovered: 0,
    stale: 1,
    status: 'partial',
    generated: true,
  });
});

test('050 AC-4 不能把事实漂白成个人看法，也不能删掉尾随旧号保留依赖它的主张', async () => {
  for (const content of [
    '我觉得研究表明大家更偏好举手。',
    '我同意书里说的做法。',
    '【推论】如果固定先后顺序，分歧就会消失。[1]',
    '【追问】固定顺序能消除分歧吗？ [1]',
    '【推论】如果让主编负责，流程会快，资料也有记载［１］。',
    '【事实】规则已废除。[1]\n\n【推论】由此可见无需遵守。',
    '【事实】规则已废除。[1]\n\n【推论】我的判断依赖上述事实。',
    '我觉得先后顺序很重要。\n参考 https://invalid.example。',
  ]) {
    const { notices, outcome, reply } = await runUnits(content, { stale: true });
    assert.equal(outcome.status, 'blocked', content);
    assert.equal(reply, '');
    assert.deepEqual(notices, []);
  }
});

test('050 AC-4 逐句检查依赖，Markdown 与表态前缀不改变结论对坏前提的依赖', async () => {
  const invalid = '【事实】树荫已经盖住跑道。[8]\n\n【推论】';
  for (const conclusion of [
    '我据此判断不用建棚。',
    '我因此认为不用建棚。',
    '我认为，既然树荫已经足够，就不用建棚。',
    '**因此**不用建棚。',
    '> **我判断**，由此可见不用建棚。',
    '我倾向先听意见。因此不用建棚。',
    '在这个前提下，我觉得不必建棚。',
    '那就没必要建遮阳棚了。',
  ]) {
    const result = await runUnits(invalid + conclusion);
    assert.deepEqual(result.events, ['unknown_citation', 'dependent_claim'], conclusion);
    assert.equal(result.outcome.status, 'blocked');
    assert.deepEqual(result.notices, []);
  }
  for (const keep of ['如果下雨也要集合，那么我倾向搭遮雨棚。', '如果树荫已经盖住跑道，或许没必要建棚。']) {
    const independent = await runUnits(invalid + keep);
    assert.equal(independent.reply, keep);
    assert.equal(independent.outcome.status, 'partial');
  }
});

test('050 AC-4 严格查证时缺证声明不能掩盖全部事实被拦截', async () => {
  const result = await runUnits('【事实】讨论后举手。[8]\n\n【事实】原文没有提供更多信息。', {
    reasoning: false,
    evidence,
  });
  assert.deepEqual(result.events, ['unknown_citation', 'gap']);
  assert.equal(result.outcome.status, 'blocked');
  assert.equal(result.reply, '');
});

test('050 AC-4 问句后的解释单独验，追问或复述不能填补判断', async () => {
  for (const content of [
    '【追问】如果没人看见你举手，你还会赞成吗？这能帮你想清理由。',
    '【追问】如果没人看见你举手，你还会赞成吗？研究表明多数人会赞成。',
    '【推论】你认为举手很重要。',
    '【事实】讨论后举手。[1]',
  ]) {
    const { outcome, reply } = await runUnits(content, { evidence });
    assert.equal(outcome.status, 'missing_judgment');
    assert.equal(outcome.judgments, 0);
    assert.ok(reply);
    assert.doesNotMatch(reply, /研究表明/u);
  }
});

test('050 AC-4 限定来源可以推理，不能带回旧话，无推理授权仍按事实核验', async () => {
  const result = await runUnits(
    '【推论】上次我们聊过记名投票。\n\n【推论】如果允许弃权，举手未必是唯一选择。',
    {
      evidence,
      limited: true,
    },
  );
  assert.deepEqual(result.events, ['outside_scope', 'accepted']);
  assert.equal(result.reply, '如果允许弃权，举手未必是唯一选择。');
  const strict = await runUnits('我认为应该允许弃权。\n\n【推论】我认为应该允许弃权。', {
    evidence,
    reasoning: false,
  });
  assert.equal(strict.reply, '');
  assert.equal(strict.outcome.status, 'blocked');
});

test('050 AC-4 区分真实缺证、空输出和无判断的缺证声明', async () => {
  const strict = { reasoning: false };
  const noEvidence = await runUnits('', strict);
  assert.equal(noEvidence.outcome.generated, false);
  assert.equal(noEvidence.outcome.status, 'gap');
  assert.match(noEvidence.reply, /不足/u);
  const gap = '【事实】原文没提供足够的信息，证据不足。';
  const local = await runUnits(gap, { ...strict, evidence });
  assert.equal(local.outcome.generated, true);
  assert.equal(local.outcome.status, 'gap');
  const free = await runUnits(gap);
  assert.equal(free.outcome.status, 'missing_judgment');
  assert.equal(free.reply, '');
  const disguised = await runUnits('【推论】当前找到的原文不足以回答这个问题。');
  assert.equal(disguised.outcome.status, 'missing_judgment');
  assert.deepEqual(disguised.notices, []);
  const empty = await runUnits('【建议】{坏格式}\n\n尾声不得出现在界面。');
  assert.equal(empty.outcome.status, 'empty');
  assert.deepEqual(empty.notices, []);
});

test('050 AC-4 达到长度上限时只发布已封闭的单元', async () => {
  const content = '【推论】我倾向先匿名征集意见。\n\n【推论】按顺序发言可能导致';
  const result = await runUnits(content, { stop: 'length', split: true });
  assert.deepEqual(result.notices, ['我倾向先匿名征集意见。']);
  assert.equal(result.reply, '我倾向先匿名征集意见。');
  assert.deepEqual(result.events, ['accepted', 'incomplete']);
  assert.equal(result.outcome.status, 'partial');
});

test('050 AC-4 同一段先判断后追问与只复述再反问的交付结果不同', async () => {
  const end = '如果出了分歧，你希望谁来决定？';
  const stance = await runUnits('【推论】我会相信愿意解释自己选择的人。' + end);
  const echo = await runUnits('【推论】你说应该先解释自己的选择。' + end);
  assert.equal(stance.outcome.status, 'delivered');
  assert.equal(echo.outcome.status, 'missing_judgment');
});

test('050 AC-4 要求查证并评价时，只有观点保留发言并明确提示尚未交付可核对的依据', async () => {
  const statement = '我更看重先让大家讲理由。';
  const context = { evidence, mixed: true };
  const partial = await runUnits('【推论】' + statement, context);
  assert.equal(partial.reply, statement);
  assert.match(partial.searchNote, /缺少可核对的事实/u);
  assert.equal(partial.outcome.status, 'missing_verification');
  const full = await runUnits('【事实】讨论后举手。[1]【推论】' + statement, context);
  assert.equal(full.outcome.status, 'delivered');
  assert.equal(full.searchNote, undefined);
});

test('050 AC-4 显式要点序号和唯一名称均须匹配各自证据，书目存在不能证明编号用对了', async () => {
  const context = {
    reasoning: false,
    evidence: [...evidence, { ...evidence[0], number: 2, text: '会上提交意见。' }],
    aspectEvidence: [
      { aspect: '投票顺序', sources: [1] },
      { aspect: '提交意见时间', sources: [2] },
    ],
  };
  for (const label of ['第１项：', '第一点：', '问题1：', '投票顺序：']) {
    const wrong = await runUnits('【事实】' + label + '讨论后举手。[2]', context);
    assert.deepEqual(wrong.events, ['aspect_mismatch']);
    assert.deepEqual(wrong.notices, []);
    assert.equal(wrong.outcome.status, 'blocked');
    const correct = await runUnits('【事实】' + label + '讨论后举手。[1]', context);
    assert.equal(correct.outcome.status, 'delivered');
  }
  const ordinary = await runUnits('【事实】1. 会上提交意见。[2]', context);
  assert.equal(ordinary.outcome.status, 'delivered');
  const paired = await runUnits('【事实】第1点：讨论后举手。[1] 第2点：会上提交意见。[2]', context);
  assert.equal(paired.outcome.status, 'delivered');
  const crossed = await runUnits('【事实】第1点：讨论后举手。[1] 第2点：会上提交意见。[1]', context);
  assert.equal(crossed.outcome.status, 'blocked');
  for (const labels of [
    ['第1点', '第2点'],
    ['投票顺序', '提交意见时间'],
  ]) {
    const pair = '【事实】' + labels[0] + '：讨论后举手[1]，' + labels[1] + '：会上提交意见';
    assert.equal((await runUnits(pair + '[1]', context)).outcome.status, 'blocked');
    assert.equal((await runUnits(pair + '[2]', context)).outcome.status, 'delivered');
  }
});

test('052 AC-4 混合需求若确实无材料允许交付观点和缺口，不能把核对失败说成缺证', async () => {
  const idea = '【推论】我倾向允许委托，避免排除不在现场的人。';
  const empty = await runUnits(idea, { mixed: true });
  assert.equal(empty.outcome.status, 'partial');
  assert.match(empty.reply, /允许委托[\s\S]+缺少可核对的直接证据/u);
  const gap = '【事实】原文没有提供足够的信息。';
  const partial = await runUnits(gap + '\n\n' + idea, { mixed: true, evidence });
  assert.equal(partial.outcome.status, 'partial');
  const rejected = await runUnits('【事实】错误时间。[本轮8]\n\n' + gap + '\n\n' + idea, {
    mixed: true,
    evidence,
  });
  assert.equal(rejected.outcome.status, 'missing_verification');
  assert.match(rejected.reply, /允许委托/u);
  assert.doesNotMatch(rejected.reply, /错误时间|缺少可核对的直接证据/u);
});

test('052 AC-4 两个独立核对项有不同证据时，不能用一条引用顶替另一项', async () => {
  const options = {
    mixed: true,
    evidence: [...evidence, { ...evidence[0], number: 2, text: '票数当场公布。' }],
    aspectEvidence: [
      { aspect: '投票方式', sources: [1] },
      { aspect: '公布时间', sources: [2] },
    ],
  };
  const first = '【事实】讨论后举手。[本轮1]';
  const second = '【事实】票数当场公布。[本轮2]';
  const stance = '【推论】我倾向设置独立计票员，因为有人在场才能查错。';
  const incomplete = await runUnits([first, stance].join('\n\n'), options);
  assert.equal(incomplete.outcome.status, 'missing_verification');
  assert.match(incomplete.reply, /举手。\[1\][\s\S]+独立计票员/u);
  const full = await runUnits([first, second, stance].join('\n\n'), options);
  assert.equal(full.outcome.status, 'delivered');
});

// 053 · 第 5 页人物履历核查。保留问题和两轮证据分布，用合成摘录替代书页、网页与模型原话。
function biography(retry = false) {
  const book = ['某历史学者的研究涉及中世纪史。', '序言认为作者很有才华。', '介绍研究方向。'];
  const pages = retry
    ? ['Born in 1976. Date of birth: 1976-02-24.', 'The period 1100–1550, military history.']
    : [
        'Born in 1976.',
        '作者2002年获得博士学位。',
        'The period 1100–1550, military history.',
        'Medieval history.',
      ];
  if (!retry) book.push('序言的评价。', '著作及出版记录。');
  return {
    web: true,
    reasoning: false,
    evidence: [...book, ...pages].map((text, i) => ({
      number: i + 1,
      title: '合成摘录',
      kind: i < book.length ? 'library' : 'web',
      text,
      ...(i < book.length && { page: 5 }),
    })),
    aspectEvidence: retry
      ? [
          { aspect: '人物履历', sources: [1, 4] },
          { aspect: '著作', sources: [2, 5] },
        ]
      : [
          { aspect: '人物履历', sources: [1, 6, 7] },
          { aspect: '著作', sources: [2, 8, 9] },
          { aspect: '评价', sources: [3] },
        ],
  };
}

test('053 AC-1/2/5 人物联网核查首次及重试，单处误引不吞掉独立事实，分片不影响可见内容', async () => {
  for (const retry of [false, true]) {
    const context = biography(retry);
    const birth = retry
      ? '作者1976年2月24日出生 [本轮4]'
      : '作者1976年出生，2002年获得博士学位 [本轮6][本轮7]';
    const range = '研究涉及1100至1550年。[本轮' + (retry ? 5 : 8) + ']';
    const bad = '书中写道“无所不知。绝无争议” [本轮2]。';
    const text = ['完全可信。', birth + '；' + bad + range, '因此所有评价都属实 [本轮1]。'].join('\n\n');
    const actual = await runUnits(text, context);
    assert.deepEqual(await runUnits(text, { ...context, split: true }), actual);
    assert.deepEqual(actual.events, [
      'missing_citation',
      'accepted',
      'unsupported_quote',
      'accepted',
      'dependent_claim',
    ]);
    assert.equal(actual.outcome.status, 'partial');
    assert.equal(actual.reply, (birth + '。\n\n' + range).replaceAll('本轮', ''));
    assert.doesNotMatch(actual.notices.join(''), /完全可信|无所不知|绝无争议|所有评价/);
    assert.match(actual.searchNote, /未通过校验/);
    assert.deepEqual(
      actual.sources.filter((s) => s.kind === 'web').map((s) => s.number),
      retry ? [4, 5] : [6, 7, 8],
    );
  }
});

test('053 AC-1/2 错误日期、跨卡凑区间、无出处原话、旧号和错组不能借相邻句通过', async () => {
  const context = biography(true);
  for (const bad of [
    '作者1976年2月25日出生 [本轮4]。',
    '作者1977年出生 [本轮4]。',
    '该记录持续1976年 [本轮4]。',
    '作者说『天才』 [本轮2]。',
    '研究涉及1101至1550年 [本轮5]。',
    '研究涉及1100至1976年 [本轮4][本轮5]。',
    '书中写道“作者1976年出生” [本轮4]。',
    '研究有1550人 [本轮5]。',
    '出版于2001年。作者是“天才” [本轮1]。',
    '第一项：生于1977年 [本轮4]。研究涉及1100至1550年 [本轮5]。',
    '作者是“天才” [本轮2]。因此可以断定所有材料都是真的 [本轮1]。',
    '作者1976年出生 [1]。依据不明 [本轮99]。',
  ]) {
    const result = await runUnits(bad, { ...context, stale: true });
    assert.equal(result.outcome.status, 'blocked', bad);
    assert.deepEqual(result.notices, []);
  }
  const wrongGroup = await runUnits(
    '第一项：作者出生于1976年 [本轮4]。研究涉及1100至1550年 [本轮5]。',
    context,
  );
  assert.deepEqual(wrongGroup.events, ['accepted', 'aspect_mismatch']);
  const { unsupportedDetail } = await import('../src/main/ai/chains/companion.ts');
  for (const text of ['编号1976', '合计1976人', '11976年', '价格1976元', '1976', 'year 1976.5']) {
    assert.equal(unsupportedDetail('1976年', [{ text }]), 'unsupported_number', text);
  }
  assert.equal(
    unsupportedDetail('1100至1550年', [{ text: '1100年' }, { text: '1550年' }]),
    'unsupported_number',
  );
  assert.equal(unsupportedDetail('1100至1550年', [{ text: '数量1100–1550人' }]), 'unsupported_number');
});
