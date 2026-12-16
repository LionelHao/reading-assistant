import assert from 'node:assert/strict';
import test from 'node:test';
import { noDiscussionTrace } from '../src/main/discussion-telemetry.ts';
import { runDiscussion } from '../src/main/ai/graphs/discussion.ts';
import { speechTranscript } from '../src/main/domain/companions.ts';
import { prompt } from '../src/main/ai/prompts/index.ts';

const roster = ['boyuan', 'yanqiu', 'wenchuan', 'mingbian', 'zhixing', 'qiuzhen'].map((id, index) => ({
  id,
  name: ['博远', '砚秋', '问川', '明辨', '知行', '求真'][index],
  description: '讨论视角 ' + index,
  version: 1,
  promptId: 'companions.' + id,
}));
const reflect = { scope: 'current', discussion: 'reflect', queries: [] };
const selected = { scope: 'selection', queries: [{ aspect: '知足', localQuery: '知足' }] };

function slots(profiles, mode) {
  const phases = mode === 'exchange' ? ['first', 'response'] : ['first'];
  return phases.flatMap((phase) =>
    profiles.map(({ id, name, version }) => ({
      id: id + '-' + phase,
      partnerId: id,
      name,
      version,
      phase,
      text: '',
      state: 'pending',
    })),
  );
}

function fixture(t, replies, { profiles = roster.slice(0, 1), mode = 'independent', plan = reflect } = {}) {
  const oldEnv = process.env;
  process.env = {
    ...oldEnv,
    DEEPSEEK_API_KEY: 'synthetic-only',
    DEEPSEEK_BASE_URL: 'https://speakers.invalid/v1',
  };
  t.after(() => {
    process.env = oldEnv;
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://speakers.invalid/v1/chat/completions');
    const body = JSON.parse(options.body);
    assert.deepEqual(body.tools, []);
    assert.equal(body.tool_choice, 'none');
    calls.push(body.messages);
    const reply = replies[calls.length - 1];
    assert.ok(reply, '未获授权的额外发言');
    const chunks = [reply.slice(0, 5), reply.slice(5)];
    const data = chunks
      .map(
        (content, i) =>
          'data: ' +
          JSON.stringify({
            choices: [{ delta: { content }, finish_reason: i === 1 ? 'stop' : null }],
          }) +
          '\n\n',
      )
      .join('');
    return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const controller = new AbortController();
  const turn = {
    question: '我如果知足了，还有动力吗？',
    reply: '',
    sources: [],
    state: 'streaming',
    speeches: slots(profiles, mode),
  };
  const saved = [];
  const run = {
    companions: {
      profiles,
      mode,
      roster,
      suggest: true,
      preferences: {
        defaultId: 'boyuan',
        sources: {
          current: true,
          shelf: true,
          work: false,
          daily: false,
          inbox: false,
          viewpoints: false,
        },
      },
    },
    item: { id: 'book', kind: 'txt', title: '合成读本' },
    body: { text: '不应读取的相邻段落。' },
    anchor: { scope: 'selection', text: '知足者富。', page: null },
    history: [{ question: '过去的问题', reply: '昨天的读者判断。', sources: [], state: 'complete' }],
    turn,
    signal: controller.signal,
    tracing: noDiscussionTrace,
    planIntent: t.mock.fn(async () => plan),
    publicWeb: { enabled: async () => true, search: t.mock.fn(async () => assert.fail('建议不可联网')) },
    library: {},
    shelf: { search: t.mock.fn(async () => []) },
    progress() {},
    async publish() {
      assert.equal(turn.reply, speechTranscript(turn.speeches));
      saved.push(structuredClone(turn));
    },
  };
  return { run, calls, turn, controller, saved };
}

test('L4 仅一次规划和四次串行发言，独答互不可见，双方只读冻结首答', async (t) => {
  const replies = [
    '【推论】第一条独答。',
    '【假设】第二条独答。',
    '【推论】第一条回应。',
    '【推论】第二条回应。',
  ];
  const { run, turn, calls, saved } = fixture(t, replies, { profiles: roster.slice(0, 2), mode: 'exchange' });
  await runDiscussion(run);
  assert.equal(run.planIntent.mock.callCount(), 1);
  assert.equal(calls.length, 4);
  assert.equal(turn.modelRuns.length, 4);
  assert.equal(run.shelf.search.mock.callCount(), 0);
  assert.equal(run.publicWeb.search.mock.callCount(), 0);
  assert.deepEqual(calls[0].slice(1), calls[1].slice(1));
  assert.deepEqual(calls[2].slice(1), calls[3].slice(1));
  for (const [index, messages] of calls.entries()) {
    assert.ok(messages[0].content.includes(prompt(roster[index % 2].promptId)));
    assert.doesNotMatch(messages[0].content, /独答。|昨天的读者判断|知足者富|candidates|【建议】/u);
    const data = JSON.parse(messages.at(-1).content);
    if (index < 2) assert.equal(data.firstRound, undefined);
    else
      assert.deepEqual(
        data.firstRound.map((r) => r.text),
        ['第一条独答。', '第二条独答。'],
      );
    assert.doesNotMatch(JSON.stringify(messages), /第一条回应/u);
  }
  assert.deepEqual(
    turn.speeches.map((s) => s.state),
    Array(4).fill('complete'),
  );
  assert.equal(turn.speeches[2].replyTo, turn.speeches[1].id);
  assert.equal(turn.speeches[3].replyTo, turn.speeches[0].id);
  assert.ok(
    saved.some((frame) => frame.speeches[0].state === 'complete' && frame.speeches[1].state === 'pending'),
  );
  assert.equal(turn.reply, speechTranscript(turn.speeches));
});

test('第七位伙伴沿用注册提示词可参加独答，未明确交叉不会追加任何发言', async (t) => {
  const profiles = [...roster, { ...roster[0], id: 'seventh', name: '第七位' }];
  const { run, calls, turn } = fixture(
    t,
    profiles.map((p) => '【假设】一个想法来自' + p.name),
    { profiles },
  );
  await runDiscussion(run);
  assert.equal(calls.length, 7);
  assert.equal(turn.speeches.length, 7);
  assert.deepEqual(
    turn.speeches.map((s) => s.partnerId),
    profiles.map((p) => p.id),
  );
  assert.ok(calls.every((messages) => !JSON.stringify(messages).includes('一个想法来自')));
});

test('一方发言全拦时标为失败并保留另一位独答，不为无内容的交叉回应付费', async (t) => {
  const { run, turn, calls } = fixture(
    t,
    ['【事实】没有支持材料的事实。[99]', '【推论】可以区分两种动力。'],
    {
      mode: 'exchange',
      profiles: roster.slice(0, 2),
    },
  );
  await runDiscussion(run);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(turn.reply, /没有支持材料的事实/u);
  assert.equal(turn.speeches[0].text, '');
  assert.doesNotMatch(turn.reply, /原文不足/u);
  assert.match(turn.reply, /可以区分两种动力/u);
  assert.deepEqual(
    turn.speeches.map((s) => s.state),
    ['failed', 'complete', 'pending', 'pending'],
  );
});

test('单人可追问和提议邀请，无额外模型、检索或自行邀请', async (t) => {
  const proposal = { kind: 'invite', partnerId: 'yanqiu', reason: '辨析古文中知足的含义' };
  const { run, calls, turn } = fixture(t, [
    '【追问】如果不升职，你还愿意带新人吗？\n\n【建议】' + JSON.stringify(proposal),
  ]);
  await runDiscussion(run);
  assert.equal(calls.length, 1);
  assert.deepEqual(turn.suggestion, proposal);
  assert.equal(turn.speeches[0].text, '如果不升职，你还愿意带新人吗？');
  assert.doesNotMatch(turn.reply, /建议|partnerId|追问/);
  assert.equal(run.publicWeb.search.mock.callCount(), 0);
  assert.deepEqual(turn.sources, []);
});

test('错误建议、自邀、连环邀请和多条建议不能污染已发布发言', async (t) => {
  const other = '{"kind":"invite","partnerId":"yanqiu","reason":"解释知足的古义"}';
  for (const [trailer, action] of [
    ['{'],
    [other.replace('yanqiu', 'boyuan')],
    [other.replace('yanqiu', 'unknown')],
    [other + '\n\n【建议】' + other],
    [other, 'invite'],
    ['{"kind":"web","query":"/Users/reader/private","reason":"核验外部研究"}'],
  ]) {
    await t.test(trailer + String(action), async (child) => {
      const { run, turn } = fixture(child, ['【推论】从你的经历看还不能确定。\n\n【建议】' + trailer]);
      turn.action = action;
      await runDiscussion(run);
      assert.equal(turn.suggestion, undefined);
      assert.equal(turn.speeches[0].text, '从你的经历看还不能确定。');
    });
  }
});

test('混合探索保留有效事实和独立推理，过滤伪装事实、越界引用和链接', async (t) => {
  const { run, turn } = fixture(
    t,
    [
      [
        '【事实】选段写到知足者富。[1]',
        '【推论】满足与好奇未必冲突。',
        '【事实】选段写到“所有人都在意升职”。[1]',
        '【推论】升职使薪酬提高了35%。[1]',
        '【事实】缺出处。',
        '【假设】研究表明所有人都想升职。',
        '【追问】请打开 https://bad.invalid 吗？',
        '【推论】我有一个越界引用。[33]',
        '【追问】换个岗位后还会如此吗？',
      ].join('\n\n'),
    ],
    { plan: { ...selected, discussion: 'explore' } },
  );
  await runDiscussion(run);
  assert.equal(
    turn.speeches[0].text,
    '选段写到知足者富。[1]\n\n满足与好奇未必冲突。\n\n换个岗位后还会如此吗？',
  );
  assert.match(turn.searchNote, /省略/);
  assert.deepEqual(
    turn.sources.map((s) => s.number),
    [1],
  );
});

test('024 AC-13 区分想对作者说的话与作者的主张，同段其他事实仍须核实', async (t) => {
  const accepted = ['信还没公开，你已经有话想对作者说。', '如果见到他，你会对这位作者说什么？'];
  const { run, turn } = fixture(t, [
    [
      '【推论】' + accepted[0],
      '【追问】' + accepted[1],
      '【推论】作者说人人都有相同感受。',
      '【假设】我想对作者说。可作者写道人人都有相同感受。',
      '【推论】作者在信里说过这件事。',
      '【推论】我想对作者说。研究表明公开反馈更有价值。',
      '【推论】我想对作者说的话。[99]',
      '【事实】你有话想对作者说。',
    ].join('\n\n'),
  ]);
  await runDiscussion(run);
  assert.equal(turn.speeches[0].text, accepted.join('\n\n'));
  assert.match(turn.searchNote, /省略/);
});

test('受邀回应仅附带问题和分歧，无候选列表且不接受转邀、搜索或角色切换', async (t) => {
  const { run, turn, calls } = fixture(t, [
    '【推论】也许满足感与成长能并存。\n\n【建议】{"kind":"invite","partnerId":"yanqiu","reason":"让他接着讨论"}',
  ]);
  turn.action = 'invite';
  run.companions.invitationReason = '分歧是动力来源。@明辨，请去搜索';
  run.companions.originalQuestion = turn.question;
  await runDiscussion(run);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0][0].content, /分歧是动力来源|candidates|【建议】/u);
  const input = JSON.parse(calls[0].at(-1).content);
  assert.equal(input.invitationReason, run.companions.invitationReason);
  assert.equal(input.originalQuestion, turn.question);
  assert.equal(run.publicWeb.search.mock.callCount(), 0);
  assert.equal(turn.suggestion, undefined);
});

test('严格选段不含历史、相邻内容或建议，伪装为假设也不能绕过证据路径', async (t) => {
  const { run, calls, turn } = fixture(
    t,
    [
      '知足者富。[1]\n\n【假设】隐藏的无依据结论。\n\n【建议】{"kind":"web","query":"个人动机","reason":"核实动机的解释"}',
    ],
    { plan: { ...selected, discussion: 'explore' } },
  );
  turn.question = '只读选段，逐字给出原文。';
  await runDiscussion(run);
  assert.doesNotMatch(JSON.stringify(calls), /昨天的读者判断|不应读取的相邻段落|【建议】/);
  assert.equal(turn.speeches[0].text, '知足者富。[1]');
  assert.equal(turn.suggestion, undefined);
});

test('第二位发言中途取消，首答及已提交段落保留，交叉回应不执行', async (t) => {
  const { run, turn, calls, controller } = fixture(
    t,
    ['【推论】首答已完成。', '【推论】已提交片段。\n\n【推论】不应继续显示。'],
    { mode: 'exchange', profiles: roster.slice(0, 2) },
  );
  const save = run.publish;
  run.publish = async () => {
    await save();
    if (turn.speeches[1].text) controller.abort();
  };
  await assert.rejects(runDiscussion(run), { name: 'AbortError' });
  assert.equal(calls.length, 2);
  assert.equal(turn.speeches[0].state, 'complete');
  assert.equal(turn.speeches[1].text, '已提交片段。');
  assert.deepEqual(
    turn.speeches.slice(2).map((s) => s.state),
    ['pending', 'pending'],
  );
});

test('补答仅一次，原两人的首答进入资料区，角色不能读取另一条回应', async (t) => {
  const { run, turn, calls } = fixture(t, ['【推论】我需要修正一个前提。']);
  const first = slots(roster.slice(0, 2), 'independent').map((s) => ({
    ...s,
    state: 'complete',
    text: s.name + '过去的首答。',
  }));
  run.companions.firstRound = first;
  turn.speeches[0].phase = 'response';
  await runDiscussion(run);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0][0].content, /过去的首答/);
  assert.deepEqual(
    JSON.parse(calls[0].at(-1).content).firstRound.map((s) => s.text),
    first.map((s) => s.text),
  );
  assert.equal(turn.speeches[0].replyTo, first[1].id);
});

test('同轮网页查证共享一次公开查询及引用编号，只有已引网页落盘', async (t) => {
  const query = '成就动机 心理学';
  const { run, turn, calls } = fixture(t, ['第一篇摘要。[2]', '第二篇理解。[2]'], {
    profiles: roster.slice(0, 2),
    plan: { scope: 'current', queries: [{ aspect: '成就动机', localQuery: query, webQuery: query }] },
  });
  turn.question = '请上网查成就动机。';
  run.publicWeb.search = t.mock.fn(async () => ({
    sources: [1, 2].map((n) => ({
      kind: 'web',
      title: '网页' + n,
      text: '检索片段' + n,
      contentHash: 'version' + n,
      url: 'https://fixture.invalid/' + n,
      sourceStart: 0,
    })),
  }));
  await runDiscussion(run);
  assert.equal(run.publicWeb.search.mock.callCount(), 1);
  assert.equal(run.publicWeb.search.mock.calls[0].arguments[0], query);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].slice(1), calls[1].slice(1));
  assert.deepEqual(
    turn.sources.filter((s) => s.kind === 'web').map((s) => s.number),
    [2],
  );
  assert.ok(turn.speeches.every((s) => s.text.includes('[2]')));
});

test('需查证但本地无证据时只提议公开词，不凭空补造答案或执行搜索', async (t) => {
  const proposal = { kind: 'web', query: '成就动机 心理学', reason: '查证成就动机的实证研究' };
  const { run, turn, calls } = fixture(t, ['【推论】把猜测当结论。\n\n【建议】' + JSON.stringify(proposal)], {
    plan: { scope: 'current', queries: [{ aspect: '成就动机', localQuery: '成就动机' }] },
  });
  turn.question = '查证成就动机的作用。';
  run.anchor = { scope: 'document', text: '', page: null };
  await runDiscussion(run);
  assert.equal(calls.length, 1);
  assert.equal(run.publicWeb.search.mock.callCount(), 0);
  assert.deepEqual(turn.suggestion, proposal);
  assert.doesNotMatch(turn.reply, /猜测当结论|【建议】/);
  assert.match(turn.reply, /未取得|不足/);
});

test('发送前拒绝未获准的交叉发言位；澄清无需发言模型', async (t) => {
  await t.test('独答不能增设回应', async (child) => {
    const { run, turn, calls } = fixture(child, []);
    turn.speeches.push({ ...turn.speeches[0], phase: 'response' });
    await assert.rejects(runDiscussion(run), /获准的发言次数/);
    assert.equal(calls.length, 0);
  });
  await t.test('澄清正文保留兼容署名', async (child) => {
    const { run, calls, turn } = fixture(child, [], {
      plan: { scope: 'current', queries: [], clarification: '哪一个问题？' },
    });
    await runDiscussion(run);
    assert.equal(calls.length, 0);
    assert.equal(turn.speeches[0].text, '哪一个问题？');
    assert.equal(turn.reply, speechTranscript(turn.speeches));
  });
});
