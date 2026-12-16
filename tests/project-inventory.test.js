import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';

const offline = offlineOnly();
const { harness } = await import('../evals/companions/host.js');
const { payload } = await import('../evals/companions/it-fixtures.js');
const { explicitLocalScope } = await import('../src/main/ai/graphs/intent-policy.ts');

const inventory = '请看一下我知识库里收录的项目，一共有几个项目？各自有什么用途？';
const compare = '先理解这段话，再看看我现在知识库里面做的这些项目，哪个项目可以用上这条建议？';
const line = '先把每天重复的动作简化。';
const notes = Array.from({ length: 9 }, (_, i) => ({
  kind: 'project',
  title: '工具' + i,
  text: '工具' + i + '用来整理图纸。',
  path: '10-Projects/p' + i + '/p' + i + '.md',
  locator: 'L5-L7',
}));

test('054 AC-1 明确查库与来源限制优先于普通提及、引述和模型范围', () => {
  for (const question of [
    inventory,
    compare,
    '我个人知识库里有多少个项目？',
    '去我的个人知识库里面去寻找对应的项目。',
    '看看我目前的知识库里的项目清单',
  ])
    assert.equal(explicitLocalScope(question), 'projects', question);
  for (const question of [
    '我知识库里收录过类似的项目。',
    '我知识库里有几个项目需要维护。',
    '我知识库里有几个项目，你怎么看待项目管理？',
    '解释“看一下我知识库里有哪些项目”的语气。',
    '上网查知识库的定义',
  ])
    assert.equal(explicitLocalScope(question), null, question);
  for (const question of [
    '不要查我知识库里的项目。',
    '不要帮我看一下我知识库里的项目。',
    '别看我现在知识库里的项目。',
    inventory + '仅根据当前文档。',
  ])
    assert.equal(explicitLocalScope(question), 'current', question);
  assert.equal(explicitLocalScope(compare + '只看这段。'), 'selection');
});

async function ask(
  question,
  { mixed = false, proposal, reply, invalidPlan = false, result = { hits: notes, projectCount: 9 } } = {},
) {
  const h = harness({ id: 'projects', actors: ['博远'], steps: [question] });
  const calls = [];
  h.plan = proposal ?? {
    scope: mixed ? 'projects' : 'selection',
    goal: mixed ? 'mixed' : 'fact',
    queries: [
      { aspect: '项目用途', localQuery: '用途' },
      { aspect: '项目范围', localQuery: '范围' },
    ],
  };
  h.deps.projects.search = async (query, project, overview, signal, hint, sources, catalog) => {
    calls.push({ query, hint, catalog });
    return result;
  };
  h.deps.library.list = h.deps.library.text = h.deps.shelf.search = () => assert.fail('不可读取书架');
  h.replies.push(
    reply ??
      ((messages) => {
        const refs = payload(messages)
          .evidence.map((s) => s.number)
          .join('');
        return mixed
          ? '【事实】选段建议简化重复动作，工具用来整理图纸。' +
              refs +
              '\n\n【推论】我会优先改进整理图纸的流程，因为反复归类容易浪费时间。'
          : '【事实】这些工具用来整理图纸。' + refs;
      }),
  );
  await h.start({
    scope: 'selection',
    text: line,
    page: 1,
    start: 9,
    end: 9 + line.length,
    sourcePrefix: '禁止邻文',
  });
  await h.store.update(h.id, (session) =>
    session.turns.push({ question: '旧问题', state: 'complete', reply: '旧答复', sources: [] }),
  );
  const systems = [];
  const session = await offline.withReceiver(
    (messages) => {
      systems.push(messages[0].content);
      return h.receive(messages);
    },
    () => h.ask(),
  );
  assert.equal(offline.blocked, 0);
  assert.equal(h.plans.length, 1);
  assert.equal(h.requests.length, !invalidPlan && result.hits.length ? 1 : 0);
  assert.equal(h.prefs.sources.work, false);
  assert.doesNotMatch(JSON.stringify([h.plans, h.requests]), /禁止邻文|旧答复|旧问题/u);
  return {
    calls,
    systems,
    turn: session.turns.at(-1),
    plan: h.plans[0].input,
    speech: h.requests.length ? payload(h.requests[0]) : undefined,
  };
}

test('054 AC-1/2 默认设置下盘点多项目只读一次，规划冲突不覆盖明确范围', async () => {
  const { calls, turn, plan, speech } = await ask(inventory);
  assert.deepEqual(calls, [{ query: '用途 范围', hint: inventory, catalog: true }]);
  assert.equal(plan.selection, undefined);
  assert.equal(speech.scope, 'projects');
  assert.equal(speech.selection, undefined);
  assert.equal(speech.evidence.length, 9);
  assert.match(speech.searchNote, /9 个项目/u);
  assert.equal(turn.lookups[0].projectMatches, 9);
  assert.equal(turn.state, 'complete');
});

test('054 AC-3 解读后应用建议时选段与项目分别可引，盘点不包含划线', async () => {
  const { calls, turn, plan, speech } = await ask(compare, { mixed: true });
  assert.equal(calls.length, 1);
  assert.equal(plan.selection, line);
  assert.equal(speech.selection, line);
  assert.equal(speech.evidence[0].text, line);
  assert.equal(turn.sources[0].start, 9);
  assert.equal(turn.lookups[0].projectMatches, 9);
  assert.ok(speech.aspectEvidence.every((a) => a.sources.length === 9 && !a.sources.includes('[本轮1]')));
  assert.equal(turn.state, 'complete');
  assert.match(turn.reply, /\[1\].*\[10\]/u);
});

test('054 AC-2/3 只查、排除与主题查找均不夹带划线，单项目保持普通搜索', async () => {
  for (const text of [
    '只查知识库，找找与这段话相似的项目。',
    '忽略选段，看看我知识库里的 p1 项目。',
    '看看我知识库里的 p1 项目有哪些功能？',
    '看看我知识库里的 p1 项目，找和这段相似的资料。',
  ]) {
    const { calls, speech } = await ask(text, { result: { hits: notes.slice(0, 1) } });
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => !c.catalog));
    assert.ok(!JSON.stringify(speech).includes(line));
  }
});

test('054 AC-2 盘点结果明确区分未完成、零命中与部分覆盖', async () => {
  const truncated = await ask(inventory, { result: { hits: notes, projectCount: 32 } });
  assert.match(truncated.turn.searchNote, /共 32 个.*9 个项目/u);
  assert.equal(truncated.turn.lookups[0].projectMatches, 9);
  for (const result of [
    { hits: [], projectCount: 0 },
    { hits: [], note: '版本未核实' },
  ]) {
    const { turn } = await ask(inventory, { result });
    const [lookup] = turn.lookups;
    assert.equal(lookup.projectMatches, result.note ? null : 0);
    assert.equal(Boolean(lookup.projectUnavailable), Boolean(result.note));
    assert.match(turn.searchNote, result.note ? /版本未核实/u : /共 0 个/u);
  }
});

test('054 AC-3 明确排除、限定知识库及仅按选段找线索时保持项目专查', async () => {
  for (const question of [
    '理解这段，只查我知识库里的这些项目，分别是做什么的？',
    '忽略选段，看看我知识库里所有项目的用途。',
    '根据这段话，看看我知识库里哪些项目和它相关？',
  ]) {
    const { calls, speech } = await ask(question);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].catalog);
    assert.ok(!JSON.stringify(speech).includes(line));
  }
});

test('055 AC-3 盘点不可用时保留重试入口，不让伙伴只用选段发言', async () => {
  const { calls, turn, speech } = await ask(compare, {
    mixed: true,
    result: { hits: [], note: '项目目录尚未同步。' },
  });
  assert.equal(calls.length, 1);
  assert.equal(turn.state, 'failed');
  assert.equal(turn.speeches[0].state, 'failed');
  assert.equal(turn.lookups[0].projectUnavailable, true);
  assert.match(turn.error, /知识库.*重试/u);
  assert.equal(turn.reply, '');
  assert.equal(speech, undefined);
});

const explore = {
  scope: 'projects',
  goal: 'explore',
  queries: [{ aspect: '项目用途', localQuery: '简化操作' }],
};

test('056 AC-1 项目选择保持一次本地检索，模型误填目标也要求事实和推荐分别交付', async () => {
  for (const proposal of [explore, { ...explore, discussion: 'explore' }, { ...explore, goal: 'fact' }]) {
    const { calls, turn, systems } = await ask(compare, { mixed: true, proposal });
    assert.equal(turn.state, 'complete');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].catalog);
    assert.match(systems[0], /"scope":"projects","goal":"mixed"/u);
    assert.match(systems[1], /每个项目分段引用/u);
  }
});

test('056 AC-1 盘点本身、拒绝建议、限定选段和不完整或冲突的探索计划不接受纠偏', async () => {
  for (const [question, proposal] of [
    [inventory, explore],
    ['看看我知识库里哪些项目记录了用户建议？', explore],
    [compare + '不要推荐。', explore],
    [compare + '只看选段。', explore],
    [compare, { ...explore, scope: 'all' }],
    [compare, { ...explore, discussion: 'reflect' }],
    [compare, { ...explore, queries: [] }],
    [compare, { ...explore, queries: [{ ...explore.queries[0], webQuery: 'demo' }] }],
  ]) {
    const { calls, turn } = await ask(question, { proposal, invalidPlan: true });
    assert.equal(calls.length, 0);
    assert.equal(turn.state, 'failed');
    assert.match(turn.error, /规划格式无效/u);
  }
});

test('056 AC-2 项目事实按各自出处保留，误引与依赖它的断言不能靠其他编号过关', async () => {
  const { turn } = await ask(compare, {
    mixed: true,
    reply:
      '【事实】工具0用来“整理图纸”[本轮2]；工具1用来“打印地图”[本轮3]；因此它可以打印彩色地图[本轮3]；工具2用来整理图纸[本轮4]。还有一个“新项目”。\n\n【推论】我会优先改进工具0的整理流程。',
  });
  assert.equal(turn.state, 'complete');
  assert.match(turn.reply, /工具0用来“整理图纸”\[2\]/u);
  assert.match(turn.reply, /工具2用来整理图纸\[4\]/u);
  assert.doesNotMatch(turn.reply, /地图|新项目|\[3\]/u);
  assert.match(turn.searchNote, /已省略/u);
});

const paired = '【推论】最贴合这条建议的是 P0：它用来“整理图纸”[本轮2]。';
test('056 AC-3 推荐和可核实的项目用途合写，保留原句、项目编号和省略提示', async () => {
  for (const start of [
    paired,
    '【推论】最值得用这个“省时省事”来改进的，我选 工具0。原因是它能“整理图纸”[本轮2]。',
  ]) {
    const { turn } = await ask(compare, { mixed: true, reply: start + '另一个项目“无依据”[本轮4]。' });
    assert.equal(turn.state, 'complete');
    assert.match(turn.reply, /(?:P0|我选 工具0).*“整理图纸”\[2\]/u);
    assert.doesNotMatch(turn.reply, /无依据|省时省事/u);
    assert.match(turn.searchNote, /已省略/u);
  }
});

test('056 AC-3 错项目、错标记、误引、数字、条件、假设和单独立场不能冒充项目核查', async () => {
  for (const reply of [
    paired.replace('本轮2', '本轮3'),
    paired.replace('本轮2', '本轮1'),
    paired.replace('本轮2', '旧引2'),
    paired.replace('本轮2', '本轮99'),
    paired.replace('整理图纸', '打印地图'),
    paired.replace('[本轮2]', '，效率提高90%[本轮2]'),
    paired.replace('最贴合', '如果最贴合'),
    paired.replace('推论', '假设'),
    paired.replace('它用来“整理图纸”', '它最值得推荐'),
    paired.replace('它用来', '它可能用来'),
    paired.replace('它用来“整理图纸”', '它的“整理图纸”很棒'),
    paired.replace('。', '。[本轮3]'),
    paired.replace('[本轮2]', '，增长90%[本轮2]') + '这种增长太惊人了。',
  ]) {
    const { turn } = await ask(compare, { mixed: true, reply });
    assert.equal(turn.state, 'failed', reply);
    assert.equal(turn.reply, '', reply);
  }
});

const known = '【事实】工具0用来整理图纸[本轮2]。工具1用来整理图纸[本轮3]。';
const withGap = known + '资料没有提供耗时。';
const recommend = (reply, options) => ask(compare, { mixed: true, reply, ...options });

test('057 AC-1 已核实的项目允许在判断中再次被引用，坏引语不吞掉独立建议', async () => {
  const { turn } = await recommend(
    withGap +
      '\n\n【推论】工具0更值得先改，因为“整理图纸”适合批量处理；可以先观察入口好不好找。[本轮2]工具1的“自动盖章”也值得试。[本轮3]所以可以取消审核。',
  );
  assert.equal(turn.state, 'complete');
  assert.match(turn.reply, /工具0更值得先改.*好不好找。\[2\]/u);
  assert.doesNotMatch(turn.reply, /盖章|取消审核/u);
  assert.match(turn.searchNote, /已省略/u);
});

test('057 AC-1 引号里的项目全名可由同一张卡片的项目标题验证，其他引语不能借名', async () => {
  const { turn } = await recommend(
    '【事实】“工具0”用于整理图纸[本轮2]。“工具4”用于整理图纸[本轮3]。“工具”可拆页[本轮4]。\n\n【推论】优先考虑工具0，先观察整理时的重复操作。',
    { result: { hits: notes.map((n) => ({ ...n, text: '用于整理图纸。' })), projectCount: 9 } },
  );
  assert.equal(turn.state, 'complete');
  assert.match(turn.reply, /“工具0”用于整理图纸\[2\]/u);
  assert.doesNotMatch(turn.reply, /工具4|拆页/u);
});

test('057 AC-1/2 错项目、纯问题、重复事实、空标记和漏掉的前提都不能完成推荐', async () => {
  for (const judgment of [
    '你选工具0吗？[本轮2]',
    '工具0[本轮2]。',
    '工具0和工具1这两个结果说明方案可靠。',
    '工具0该改[本轮3]；工具1该留[本轮2]。',
    '工具0该改[本轮3]。但它更容易维护。',
    '选段里“快速归档”适合工具0。',
    '工具0的“秘密材料”最适合先改。请看[本轮2]。',
    'https://invalid.invalid?工具0值得推荐。',
    '[本轮2]。',
    '工具0用来整理图纸[本轮2]。',
    '工具0需要简化入口[本轮3]。',
    '工具0需要简化入口[旧引2]。',
    '工具0可省90%的时间[本轮2]。',
    '工具0值得试试[本轮8]。',
    '因此推荐工具0[本轮2]。',
    '这两个结果说明工具0值得推荐[本轮2]。',
    '工具0的这三个仓库值得简化。',
    '工具0和工具7这两个项目更合适。因此可以忽略风险。',
  ]) {
    const { turn } = await recommend(withGap + '\n\n【推论】' + judgment);
    assert.equal(turn.state, 'failed', judgment);
    assert.doesNotMatch(
      turn.reply,
      /选工具|简化|值得|推荐|合适|忽略风险|可靠|该改|该留|秘密材料|容易维护|快速归档/u,
    );
  }
});

test('057 AC-2 有局部列举或对应项目资料时可识别指代，不解锁其他项目和因果', async () => {
  const result = {
    hits: notes.map((n, i) =>
      i ? n : { ...n, text: '工具0在桌面、手机和平板上展示图纸，支持三个独立终端。' },
    ),
    projectCount: 9,
  };
  const { turn } = await recommend(
    '【事实】工具0用来展示图纸[本轮2]。工具1用来整理图纸[本轮3]。资料未提供耗时。\n\n【推论】我更看好**工具0**和**工具1**这两个项目。工具0跨桌面、手机和平板，这三个终端切换起来可能麻烦。工具1的这三个终端也该调整。因此两个都要重做。',
    { result },
  );
  assert.equal(turn.state, 'complete');
  assert.match(turn.reply, /更看好\*\*工具0\*\*和\*\*工具1\*\*这两个项目/u);
  assert.match(turn.reply, /三个终端切换起来/u);
  assert.doesNotMatch(turn.reply, /也该调整|两个都要重做/u);
});

test('057 AC-3 常规盘点不套用推荐要求，独立推荐经逐字分片保留，截断不展示草稿', async () => {
  const ordinary = await ask(inventory);
  assert.doesNotMatch(ordinary.systems[1], /先在心里比较/u);
  const start = known + '\n\n【推论】我倾向工具0，因为批量整理能省事。工具1能省九十分钟。';
  const chars = [...start];
  for (const stop of ['stop', 'length']) {
    const { turn, systems } = await recommend(() => {
      const data = chars
        .map(
          (content, i) =>
            'data: ' +
            JSON.stringify({
              choices: [{ delta: { content }, finish_reason: i === chars.length - 1 ? stop : null }],
            }) +
            '\n\n',
        )
        .join('');
      return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    });
    assert.match(systems[1], /先在心里比较/u);
    assert.equal(turn.state, stop === 'stop' ? 'complete' : 'failed');
    assert.equal(turn.reply.includes('我倾向工具0'), stop === 'stop');
    assert.doesNotMatch(turn.reply, /九十分钟/u);
  }
});

test('057 AC-1/3 成对推荐后的可用建议单独保留，重复标点不影响尾随的卡号', async () => {
  const { turn } = await recommend(paired + '我建议先合并图库。工具0能省四十分钟。');
  assert.equal(turn.state, 'complete');
  assert.match(turn.reply, /先合并图库/u);
  assert.doesNotMatch(turn.reply, /四十分钟/u);
  const { turn: spaced } = await recommend(known + '\n\n【推论】工具02我不熟悉，但我会先改工具0。[本轮2]。');
  assert.equal(spaced.state, 'complete');
  assert.match(spaced.reply, /先改工具0。\[2\]/u);
  assert.doesNotMatch(spaced.searchNote, /已省略/u);
});
