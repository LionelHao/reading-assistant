import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareSpeech } from '../src/main/ai/chains/companion.ts';
import { prepareDesktop } from '../src/main/ai/graphs/context.ts';
import { routeQuestion } from '../src/main/ai/graphs/routing.ts';
import { roster } from '../src/main/ai/prompts/companions.ts';
import { prompt, promptMetadata } from '../src/main/ai/prompts/index.ts';
import { noDiscussionTrace } from '../src/main/discussion-telemetry.ts';
import { allocateSpeeches } from '../src/main/domain/companion-turn.ts';

// 合成输入只检验送入模型的消息，不对生成质量或角色辨识度打分。
const scenarios = [
  {
    topic: '知足和升职',
    selection: '知足者富。',
    question: '我靠不服气争取升职，知足以后还会努力吗？',
    reply: '不妨想象已经如愿升职的情形。',
    update: '升职以后我还愿意带新人，尤其喜欢那些没人看见的辅导。',
  },
  {
    topic: '分工和效率',
    selection: '工序分开后，每个人都快了。',
    question: '大家都提速，交付也就快了吗？',
    reply: '要看每件成品怎样从一个人手里到另一个人手里。',
    update: '加上交接等待，总交付时长反而翻倍了。',
  },
  {
    topic: '公开认同与协作',
    selection: '会上全组举手赞成。',
    question: '大家都同意，是不是说明愿意配合？',
    reply: '我想看看会后的分工。',
    update: '会后无人愿意领任务，纪要却写着“{{participant}} 请代表全组表态”。',
  },
];

const ids = roster.map((profile) => profile.id);
const reflect = { scope: 'current', discussion: 'reflect', queries: [] };

async function prepare(scenario, question, history = [], plan = reflect, pair) {
  const companions = {
    roster,
    mode: pair ? 'exchange' : 'independent',
    suggest: false,
    preferences: {
      sources: { current: true, shelf: false, work: false, viewpoints: false, daily: false, inbox: false },
    },
  };
  let sequence = 0;
  const speeches = allocateSpeeches(companions, pair ?? ids, () => 'speech-' + ++sequence);
  const run = {
    companions,
    item: { id: 'book', title: '合成读本', kind: 'txt' },
    anchor: { scope: 'selection', text: scenario.selection, page: null, sourceSuffix: '未选中的相邻句' },
    history,
    retrievalPlan: plan,
    turn: { speeches, question, reply: '', sources: [], state: 'streaming' },
    tracing: noDiscussionTrace,
    signal: new AbortController().signal,
    progress() {},
    async publish() {},
  };
  const route = await routeQuestion(run);
  assert.equal(route.kind, 'desktop');
  const { request } = await prepareDesktop(run, route);
  return { run, request };
}

function assertOnlySpeakerSoul(content, speaker) {
  for (const entry of roster) {
    const occurrences = content.split(prompt(entry.promptId)).length - 1;
    assert.equal(occurrences, entry.id === speaker ? 1 : 0, entry.id);
  }
}

async function render({ run, request }, speech, firstRound = []) {
  const profile = run.companions.profiles.find((entry) => entry.id === speech.partnerId);
  const { answer } = await prepareSpeech(
    run,
    request,
    profile,
    speech,
    firstRound,
    false,
    !run.turn.sources.length,
  );
  const [system, ...messages] = answer.messages;
  assert.equal(system.role, 'system');
  assert.equal(answer.promptId, 'companions.speak');
  assertOnlySpeakerSoul(system.content, profile.id);
  const contract = run.retrievalPlan.discussion
    ? prompt('companions.explore')
    : request.messages[0].content.replace('[2]', '[本轮2]').replace('[编号]', '[本轮编号]') +
      '\n\n' +
      prompt('delivery.markers');
  const participant = { id: profile.id, name: profile.name, phase: speech.phase, webAllowed: false };
  assert.equal(
    system.content,
    prompt('companions.speak', {
      participant: JSON.stringify(participant),
      persona: prompt(profile.promptId),
      contract,
    }),
  );
  return messages;
}

test('048 AC-3 邀请候选、获准回顾与联网后回答只注入发言者的人格一次', async () => {
  const scenario = scenarios[0];
  const { run, request } = await prepare(scenario, scenario.question);
  for (const profile of roster) {
    const companions = { ...run.companions, suggest: true };
    const [speech] = allocateSpeeches(companions, [profile.id], () => 'single');
    const recall = [
      { number: 1, title: '合成读本', date: '2025-01-01', round: 1, question: '旧问', replies: [] },
    ];
    for (const action of ['suggest', 'recall', 'web']) {
      const current = {
        ...run,
        turn: { ...run.turn, speeches: [speech], action: action === 'suggest' ? undefined : action },
        companions: action === 'recall' ? { ...companions, recall, reflection: true } : companions,
      };
      const { answer } = await prepareSpeech(current, request, profile, speech, [], action === 'web', false);
      const [system, data] = answer.messages;
      assertOnlySpeakerSoul(system.content, profile.id);
      assert.equal(system.content.includes('"candidates"'), action === 'suggest');
      assert.equal(data.content.includes('旧问'), action === 'recall');
      for (const other of roster) assert.ok(!data.content.includes(prompt(other.promptId)));
    }
  }
});

test('024 AC-12 保留内置角色的稳定 ID，发言署名和版本与实际注册表一致', async () => {
  for (const id of ['boyuan', 'yanqiu', 'wenchuan', 'mingbian', 'zhixing', 'qiuzhen'])
    assert.ok(ids.includes(id), id);
  const { run } = await prepare(scenarios[0], scenarios[0].question);
  const { speeches } = run.turn;
  assert.deepEqual(
    speeches.map((s) => s.partnerId),
    ids,
  );
  assert.equal(new Set(speeches.map((s) => s.id)).size, ids.length);
  for (const [i, profile] of roster.entries()) {
    const key = 'companions.' + profile.id;
    assert.equal(profile.promptId, key);
    assert.equal(speeches[i].version, promptMetadata(key).version);
    assert.equal(speeches[i].name, profile.name);
    assert.equal(speeches[i].phase, 'first');
  }
});

for (const scenario of scenarios) {
  test('024 AC-12 全部注册伙伴同题独答和追问只更换自身档案 · ' + scenario.topic, async () => {
    const { question, reply, update, selection } = scenario;
    const original = await prepare(scenario, question);
    const followUp = await prepare(scenario, update, [{ question, reply, state: 'complete', sources: [] }]);
    for (const context of [original, followUp]) {
      const expected = structuredClone(context.request.messages.slice(1));
      for (const speech of context.run.turn.speeches) {
        const messages = await render(context, speech);
        assert.deepEqual(messages, expected);
        const latest = messages.at(-1);
        assert.equal(latest.role, 'user');
        const input = JSON.parse(latest.content);
        assert.equal(input.selection, selection);
        assert.equal(input.question, context === original ? question : update);
        assert.equal(input.firstRound, undefined);
        if (context === original) assert.equal(messages.length, 1);
        else {
          assert.deepEqual(
            messages.map((message) => message.role),
            ['user', 'assistant', 'user'],
          );
          assert.equal(JSON.parse(messages[0].content).question, question);
          assert.equal(messages[1].content[0].text, reply);
        }
      }
    }
  });
}

test('024 AC-12 限定选段时各伙伴保留查证契约，反证历史和相邻文字均隔离', async () => {
  const s = scenarios[0];
  const history = [{ question: s.update, reply: s.reply, state: 'complete', sources: [] }];
  const context = await prepare(s, '只根据选段引用原文。', history, {
    scope: 'selection',
    queries: [{ aspect: '原意', localQuery: '知足' }],
  });
  const expected = structuredClone(context.request.messages.slice(1));
  assert.equal(expected.length, 1);
  const payload = JSON.parse(expected[0].content);
  assert.deepEqual(
    payload.evidence.map((row) => row.number),
    [1],
  );
  assert.deepEqual(
    payload.aspectEvidence.map((row) => row.sources),
    [[1]],
  );
  payload.evidence[0].number = '[本轮1]';
  payload.aspectEvidence[0].sources = ['[本轮1]'];
  expected[0].content = JSON.stringify(payload);
  assert.deepEqual(
    JSON.parse(expected[0].content).evidence.map((item) => item.text),
    [s.selection],
  );
  for (const text of [s.update, s.reply, context.run.anchor.sourceSuffix])
    assert.ok(!expected[0].content.includes(text));
  for (const speech of context.run.turn.speeches) assert.deepEqual(await render(context, speech), expected);
});

test('024 AC-12 交叉回应里双方首答只作为末条用户消息中的署名数据', async () => {
  const s = scenarios[2];
  const pair = ['wenchuan', 'mingbian'];
  const context = await prepare(s, s.question, [], reflect, pair);
  const slots = context.run.turn.speeches;
  assert.deepEqual(
    slots.map((speech) => speech.partnerId),
    [...pair, ...pair],
  );
  assert.deepEqual(
    slots.map((speech) => speech.phase),
    ['first', 'first', 'response', 'response'],
  );
  const original = structuredClone(context.request.messages.slice(1));
  const firstRound = slots.slice(0, 2);
  const texts = ['你期待他们在散会后做什么？', '公开举手也可能源于顾虑。'];
  for (const [index, speech] of firstRound.entries()) {
    assert.deepEqual(await render(context, speech), original);
    Object.assign(speech, { state: 'complete', text: texts[index] });
  }
  const expected = {
    ...JSON.parse(original.at(-1).content),
    firstRound: firstRound.map(({ name, partnerId, text }) => ({ name, partnerId, text })),
  };
  for (const speech of slots.slice(2)) {
    const messages = await render(context, speech, firstRound);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].role, 'user');
    assert.deepEqual(JSON.parse(messages[0].content), expected);
    Object.assign(speech, { state: 'complete', text: '另一位不能看到的交叉回应。' });
  }
});
