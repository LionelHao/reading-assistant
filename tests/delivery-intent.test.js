import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly, stream } from '../evals/companions/offline.js';

const offline = offlineOnly();
const { answerPolicy, evidencePlan } = await import('../src/main/ai/graphs/answer-policy.ts');
const { interpretQuestion, retrievalBounds, selectionIsLookupTopic } =
  await import('../src/main/ai/graphs/intent-policy.ts');
const { planRetrievalIntent } = await import('../src/main/ai/chains/retrieval-intent.ts');
const { prepareSpeech } = await import('../src/main/ai/chains/companion.ts');
const { routeQuestion } = await import('../src/main/ai/graphs/routing.ts');
const { prepareDesktop } = await import('../src/main/ai/graphs/context.ts');
const { prepareWebAnswer } = await import('../src/main/ai/graphs/public-web.ts');
const { noDiscussionTrace } = await import('../src/main/discussion-telemetry.ts');
const { prompt, roster } = await import('../src/main/ai/prompts/index.ts');

const profile = roster[0];
const query = { aspect: '庭院开放', localQuery: '庭院开放' };
const selected = { scope: 'selection', queries: [query] };
const reflect = { scope: 'current', discussion: 'reflect', queries: [] };
const publicTerm = '公共空间 参与程度';

function fixture(question) {
  const calls = [];
  const item = { id: 'fixture', kind: 'txt', title: '合成读本' };
  return {
    calls,
    item,
    turn: { question, state: 'streaming', reply: '', sources: [] },
    anchor: {
      scope: 'selection',
      text: '庭院假期开放。',
      sourcePrefix: '禁入前文',
      sourceSuffix: '禁入后文',
    },
    companions: {
      profiles: [profile],
      roster,
      suggest: false,
      preferences: { sources: { current: true, shelf: true } },
    },
    history: [{ question: '上次问了什么', reply: '旧轮合成样本', state: 'complete', sources: [] }],
    tracing: noDiscussionTrace,
    signal: new AbortController().signal,
    planIntent: planRetrievalIntent,
    progress() {},
    async publish() {},
    library: { list: async () => ({ items: [item] }) },
    shelf: {
      async search(q) {
        calls.push(['local', q]);
        return [{ kind: 'library', document: item.id, title: item.title, text: '庭院周六开放。' }];
      },
    },
    publicWeb: {
      async enabled() {
        return true;
      },
      async search(q) {
        calls.push(['web', q]);
        return { sources: [{ kind: 'web', title: '模拟公开资料', text: '活动只记录参与次数。' }] };
      },
    },
  };
}

async function render(run, proposal) {
  let planning;
  const applied = await offline.withReceiver(
    (messages) => {
      assert.ok(!planning, '不能二次规划');
      assert.match(messages[0].content, /goal.*"mixed"/u);
      planning = JSON.parse(messages.at(-1).content);
      return stream(JSON.stringify(proposal));
    },
    () => interpretQuestion(run),
  );
  Object.assign(run, applied);
  const route = await routeQuestion(run);
  if (route.kind === 'clarification') return { planning, route };
  const local = route.kind === 'desktop' ? await prepareDesktop(run, route) : undefined;
  const prepared = route.webQuery ? await prepareWebAnswer(run, route, local) : local;
  const { answer } = await prepareSpeech(
    run,
    prepared.request,
    profile,
    { phase: 'first' },
    [],
    !!route.webQuery,
    false,
    prepared.evidence,
  );
  assert.equal(offline.blocked, 0);
  return { planning, route, messages: answer.messages, system: answer.messages[0].content };
}

test('050 AC-1 口语限定在规划前生效，缩至划线后仍能应邀作判断', async () => {
  for (const limit of [
    '只看这段',
    '只看这一段',
    '只看这句',
    '仅根据划线',
    '只读这一句',
    '能不能只看这处划线',
  ]) {
    const run = fixture(limit + '，你怎么看？');
    const { planning, messages, system } = await render(run, {
      goal: 'discussion',
      scope: 'all',
      queries: [{ ...query, webQuery: publicTerm }],
    });
    assert.deepEqual(
      planning.bounds,
      {
        scope: 'selection',
        locked: true,
        omitHistory: true,
        allowWeb: false,
        onlyWeb: false,
      },
      limit,
    );
    assert.equal(run.retrievalPlan.queries[0].webQuery, undefined);
    assert.equal(evidencePlan(run), 'selection');
    assert.deepEqual(answerPolicy(run), {
      goal: 'discussion',
      reasoning: true,
      requiresJudgment: true,
      limited: true,
    });
    for (const input of [planning, messages]) {
      assert.doesNotMatch(JSON.stringify(input), /旧轮合成样本|禁入前文|禁入后文/u);
      assert.match(JSON.stringify(input), /庭院假期开放/u);
    }
    assert.ok(system.includes(prompt('delivery.limited')));
    assert.ok(system.includes(prompt('delivery.judgment')));
    assert.deepEqual(run.calls, []);
  }
});

test('050 AC-1 反向对照保留普通历史，查找相近作品时划线只作主题，无选段先澄清', async () => {
  for (const prefix of ['别只看这句', '不要只看这段', '请解释“只看这一段”', '主持人说「仅根据划线」']) {
    const run = fixture(prefix + '，你怎么看？');
    const { planning, messages } = await render(run, reflect);
    assert.equal(planning.bounds.omitHistory, false);
    assert.match(JSON.stringify(messages), /旧轮合成样本/u);
    assert.equal(evidencePlan(run), 'none');
    assert.deepEqual(run.calls, []);
  }
  const topic = '只查书架，查找和这句类似的说法。';
  const search = fixture(topic);
  assert.equal(selectionIsLookupTopic(topic, 'shelf'), true);
  const { planning } = await render(search, { ...selected, goal: 'fact' });
  assert.equal(planning.selection, search.anchor.text);
  assert.equal(planning.bounds.scope, 'shelf');
  for (const text of ['只查书架，找《这句》这本书。', '只查知识库，找高亮笔的定义。', '不用参考这句。'])
    assert.equal(selectionIsLookupTopic(text, 'shelf'), false);
  assert.equal(
    search.turn.sources.some((source) => source.text === search.anchor.text),
    false,
  );
  const empty = fixture('只看这段，再上网查一下。');
  empty.anchor = { scope: 'document', text: '' };
  const result = await render(empty, reflect);
  assert.equal(result.planning, undefined);
  assert.equal(result.route.kind, 'clarification');
  assert.match(result.route.reply, /先选中/u);
  assert.deepEqual(empty.calls, []);
});

test('050 AC-2 目标、实际取证与发言约束分开，旧计划按用户请求补足判断', async () => {
  const local = { scope: 'current', queries: [query] };
  for (const [text, proposal, goal, path, judgment] of [
    ['只看这段，假期是否开放？', { ...selected, goal: 'fact' }, 'fact', 'selection', false],
    ['只看这句，解释开放是什么意思。', { ...selected, goal: 'explain' }, 'explain', 'selection', false],
    ['请反问我一个问题。', { ...reflect, goal: 'discussion' }, 'discussion', 'none', false],
    ['你觉得呢？可以说说你的想法。', reflect, 'discussion', 'none', true],
    ['只看这段，先核对开放时间，再评价这个做法。', selected, 'mixed', 'selection', true],
    ['查阅本书后谈谈你的看法。', { ...local, goal: 'mixed' }, 'mixed', 'local', true],
    [
      '请上网查公共空间参与程度，再评价这个想法。',
      {
        ...local,
        goal: 'mixed',
        queries: [{ ...query, webQuery: publicTerm }],
      },
      'mixed',
      'local_web',
      true,
    ],
  ]) {
    const run = fixture(text);
    const { system } = await render(run, proposal);
    assert.equal(answerPolicy(run).goal, goal, text);
    assert.equal(evidencePlan(run), path, text);
    assert.equal(system.includes(prompt('delivery.judgment')), judgment, text);
    assert.equal(system.includes(prompt('delivery.mixed')), goal === 'mixed', text);
    assert.equal(system.includes(prompt('companions.explore')), ['discussion', 'mixed'].includes(goal), text);
    const tools =
      path === 'local_web'
        ? [
            ['local', query.localQuery],
            ['web', publicTerm],
          ]
        : path === 'local'
          ? [['local', query.localQuery]]
          : [];
    assert.deepEqual(run.calls, tools, text);
  }
});

test('050 AC-2 接受联网建议沿用批准词和原问，不重发规划，网页查证后仍需独立判断', async () => {
  const run = fixture('假期开放庭院，你怎么看？');
  run.turn.action = 'web';
  run.companions.approvedQuery = publicTerm;
  run.companions.originalQuestion = run.turn.question;
  run.companions.previousAnswer = '我希望先了解这项活动的效果。';
  const { planning, system, messages } = await render(run, reflect);
  assert.equal(planning, undefined);
  assert.equal(evidencePlan(run), 'web');
  assert.equal(answerPolicy(run).goal, 'mixed');
  assert.ok(system.includes(prompt('delivery.judgment')));
  assert.ok(system.includes(prompt('delivery.mixed')));
  assert.doesNotMatch(JSON.stringify(messages), /旧轮合成样本|庭院假期开放/u);
  assert.deepEqual(run.calls, [['web', publicTerm]]);
});

test('050 AC-2 目标不能免除查证、恢复历史或新开来源，不接受非法结构', async () => {
  for (const proposal of [
    { ...reflect, goal: 'fact' },
    { ...reflect, goal: 'mixed' },
    { ...reflect, goal: 'invented' },
    { ...reflect, goal: 'discussion', evidencePlan: 'web' },
  ]) {
    const run = fixture('你怎么看？');
    await assert.rejects(render(run, proposal), /规划格式无效/u);
    assert.deepEqual(run.calls, []);
  }
  for (const text of [
    '只看这句，给出页码。',
    '只看这段，谁签了字？',
    '先查资料再评价。',
    '原文提到开放日吗？',
  ]) {
    const run = fixture(text);
    await assert.rejects(render(run, reflect), /规划格式无效/u);
    assert.deepEqual(run.calls, []);
  }
  for (const text of [
    '请解释“你怎么看”这句话。',
    '不要谈你的看法，只查页码。',
    '只看这段，作者的看法是什么？',
  ]) {
    const run = fixture(text);
    run.retrievalPlan = { ...selected, goal: 'fact' };
    assert.equal(answerPolicy(run).requiresJudgment, false, text);
  }
  const denied = fixture('仅根据划线，顺便只上网查开放时间。');
  assert.equal(retrievalBounds(denied).allowWeb, false);
  denied.retrievalPlan = { scope: 'current', queries: [{ ...query, webQuery: publicTerm }] };
  await assert.rejects(
    prepareWebAnswer(denied, { kind: 'web_only', webQuery: publicTerm }),
    /未授权|没有可执行/u,
  );
  assert.deepEqual(denied.calls, []);
  const earlier = fixture('我查过资料，现在你怎么看？');
  const { system } = await render(earlier, reflect);
  assert.ok(system.includes(prompt('delivery.judgment')));
  assert.deepEqual(earlier.calls, []);
});

test('050 AC-2 旧规划以空查询接续选段讨论时仍严格限源，提问和判断都能交付', async () => {
  for (const question of ['只看这段，你怎么看？', '只看这一句，请反问我一个问题。']) {
    const run = fixture(question);
    const { planning, system, messages } = await render(run, reflect);
    assert.equal(evidencePlan(run), 'selection');
    assert.equal(answerPolicy(run).limited, true);
    assert.ok(system.includes(prompt('delivery.limited')));
    assert.equal(messages.length, 2);
    assert.match(messages.at(-1).content, /庭院假期开放/u);
    assert.doesNotMatch(JSON.stringify([planning, messages]), /旧轮合成样本|禁入前文|禁入后文/u);
    assert.deepEqual(run.calls, []);
  }
});

test('050 直接向伙伴征求某个主题的看法，旧计划也必须交付判断', async () => {
  const run = fixture('我想听听你对于合作改稿的看法。');
  const { system } = await render(run, reflect);
  assert.equal(answerPolicy(run).requiresJudgment, true);
  assert.ok(system.includes(prompt('delivery.judgment')));
  assert.deepEqual(run.calls, []);
});

test('052 AC-2 选段直答与主动查阅分别渲染判断要求，只向模型交付实际获准的内容', async () => {
  const limited = fixture('仅根据这处划线，说说你的想法。');
  const direct = await render(limited, { ...reflect, scope: 'selection', goal: 'discussion' });
  const data = JSON.parse(direct.messages.at(-1).content);
  assert.equal(data.selection, limited.anchor.text);
  assert.deepEqual(data.evidence ?? [], []);
  assert.equal(direct.messages.length, 2);
  assert.ok(direct.system.includes(prompt('delivery.limited')));
  assert.ok(direct.system.includes(prompt('delivery.judgment')));
  assert.deepEqual(limited.calls, []);

  const open = fixture('假期开放庭院，你怎么看？');
  const local = await render(open, {
    scope: 'current',
    goal: 'explore',
    discussion: 'explore',
    queries: [query],
  });
  assert.equal(answerPolicy(open).goal, 'discussion');
  assert.ok(local.system.includes(prompt('delivery.judgment')));
  assert.deepEqual(open.calls, [['local', query.localQuery]]);
  const { evidence } = JSON.parse(local.messages.at(-1).content);
  assert.deepEqual(evidence.map((row) => row.text), [open.anchor.text, '庭院周六开放。']);
  assert.deepEqual(evidence.map((row) => row.number), ['[本轮1]', '[本轮2]']);
});
