import assert from 'node:assert/strict';
import test from 'node:test';
import { planRetrievalIntent } from '../src/main/ai/chains/retrieval-intent.ts';
import { retrievalBounds } from '../src/main/ai/graphs/intent-policy.ts';
import { noDiscussionTrace } from '../src/main/discussion-telemetry.ts';

const bounds = { scope: 'current', locked: false, allowWeb: true, onlyWeb: false, omitHistory: false };
const selection = '这段读者的笔记只应出现在允许的本地上下文中。';
const question = '请上网分别查它的原理与用途。';
const comparison = [
  { aspect: '原理', localQuery: '热泵 原理', webQuery: 'heat pump operating principle' },
  { aspect: '用途', localQuery: '热泵 用途', webQuery: 'heat pump applications' },
];
const answer = { scope: 'shelf', queries: comparison };

function fixture(t, result = answer) {
  const previous = process.env;
  process.env = {
    ...previous,
    DEEPSEEK_API_KEY: 'synthetic-only',
    DEEPSEEK_BASE_URL: 'https://planner.invalid/v1',
  };
  t.after(() => {
    process.env = previous;
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://planner.invalid/v1/chat/completions');
    calls.push(JSON.parse(options.body));
    if (result instanceof Response) return result;
    const snapshot = {
      choices: [
        {
          delta: { content: typeof result === 'string' ? result : JSON.stringify(result) },
          finish_reason: 'stop',
        },
      ],
    };
    return new Response('data: ' + JSON.stringify(snapshot) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const controller = new AbortController();
  const run = {
    item: { id: 'fixture-doc', title: '本地读本' },
    anchor: { text: selection },
    body: { text: '未授权的相邻段落。' },
    history: [
      ...Array.from({ length: 5 }, (_, i) => ({
        state: 'complete',
        question: '历史-' + i,
        reply: '旧答-' + i,
      })),
      { state: 'complete', question: '热泵是什么？', reply: '讨论的是热泵。' },
      { state: 'cancelled', question: '已取消的轮次', reply: '未完成的假答案' },
    ],
    turn: { question, reply: '', sources: [] },
    signal: controller.signal,
    tracing: noDiscussionTrace,
    publish: () => assert.fail('规划草稿不能发送给窗口'),
  };
  return { calls, run, controller };
}

test('一次无工具的模型规划用有限历史理解指代并拆出独立子问题', async (t) => {
  const { calls, run } = fixture(t);
  assert.deepEqual(await planRetrievalIntent(run, bounds), answer);
  assert.equal(calls.length, 1);
  const request = calls[0];
  assert.deepEqual(request.tools, []);
  assert.equal(request.tool_choice, 'none');
  assert.deepEqual(
    request.messages.map((m) => m.role),
    ['system', 'user'],
  );
  assert.match(request.messages[0].content, /指代换成实际对象/);
  assert.match(request.messages[0].content, /每条 localQuery 同时保留具体主体和所问属性/u);
  assert.match(request.messages[0].content, /对象明确时不因来源冲突而澄清/u);
  assert.match(request.messages[0].content, /检索来源和执行顺序不算子问题/u);
  assert.match(request.messages[0].content, /只列一项，同时填写 localQuery 和 webQuery/u);
  assert.match(request.messages[0].content, /分别询问不同对象或属性时才拆开/u);
  const input = JSON.parse(request.messages[1].content);
  assert.equal(input.question, question);
  assert.equal(input.selection, selection);
  assert.equal(input.currentDocument, '本地读本');
  assert.equal(input.history.length, 4);
  assert.match(JSON.stringify(input.history), /热泵/);
  assert.doesNotMatch(JSON.stringify(input), /历史-0|未完成的假答案|未授权的相邻段落/);
  assert.equal(run.turn.reply, '');
});

test('严格范围锁定规划结果并在发送模型请求前裁剪，模型不能自行扩大来源', async (t) => {
  const { run, calls } = fixture(t);
  for (const scope of ['selection', 'current', 'shelf', 'other', 'projects', 'all']) {
    const plan = await planRetrievalIntent(run, {
      ...bounds,
      scope,
      locked: true,
      allowWeb: false,
      omitHistory: true,
    });
    assert.equal(plan.scope, scope);
    assert.ok(plan.queries.every((entry) => entry.webQuery === undefined));
    const input = JSON.parse(calls.at(-1).messages[1].content);
    assert.equal(input.history, undefined);
    assert.equal(input.currentDocument, scope === 'current' ? '本地读本' : undefined);
    assert.equal(input.selection, ['selection', 'current'].includes(scope) ? selection : undefined);
  }
  const only = await planRetrievalIntent(run, { ...bounds, onlyWeb: true, omitHistory: true });
  assert.equal(only.scope, bounds.scope);
  assert.deepEqual(only.queries, comparison);
  assert.doesNotMatch(calls.at(-1).messages[1].content, /本地读本|读者的笔记|旧答|讨论的是热泵/);
});

test('资料库和 dev-brain 定向查题只在指代选段时用它规划，旧讨论、邻段和书名不进入规划', async (t) => {
  const { run, calls } = fixture(t, {
    scope: 'current',
    queries: [{ aspect: '面试题', localQuery: '智能体 记忆 面试题' }],
  });
  run.item.id = 'book';
  for (const [question, scope, refersToSelection] of [
    ['看下资料库里有没有接近这段话的面试题，有的话把完整的题目和答案给我', 'all', true],
    ['看下资料里有没有接近这段话的面试题，有的话把完整的题目和答案给我', 'all', true],
    ['去知识库里找和这段话相关的面试题', 'projects', true],
    ['去知识库里找 Agent 记忆的面试题', 'projects', false],
    ['不要参考这段话，去知识库里找 Agent 记忆的面试题', 'projects', false],
    ['去知识库里找标题为“这段话”的文章', 'projects', false],
  ]) {
    run.turn.question = question;
    const bounds = retrievalBounds(run);
    assert.deepEqual(
      bounds,
      { scope, locked: true, allowWeb: false, onlyWeb: false, omitHistory: true },
      question,
    );
    assert.equal((await planRetrievalIntent(run, bounds)).scope, scope, question);
    const input = JSON.parse(calls.at(-1).messages[1].content);
    assert.equal(input.selection, refersToSelection ? selection : undefined, question);
    assert.equal(input.currentDocument, undefined);
    assert.equal(input.history, undefined);
    assert.doesNotMatch(JSON.stringify(input), /未授权的相邻段落|旧答-/);
  }
});

test('重复查询去重，超预算、缺字段和畸形 JSON 均不能执行或重发', async (t) => {
  const { run, calls } = fixture(t, {
    scope: 'current',
    queries: [comparison[0], comparison[0], comparison[1]],
  });
  assert.deepEqual((await planRetrievalIntent(run, bounds)).queries, comparison);
  assert.equal(calls.length, 1);
  for (const value of [
    '不是 JSON 的规划草稿。',
    { scope: 'shelf', queries: [] },
    { scope: 'all', queries: Array(4).fill(comparison[0]) },
    { scope: 'current', queries: [{ aspect: '问题', localQuery: '' }] },
    { scope: 'current', queries: comparison, clarification: '冲突的结果' },
    { scope: 'current', queries: comparison, tool: 'search' },
  ]) {
    await t.test('拒绝 ' + JSON.stringify(value).slice(0, 35), async (child) => {
      const f = fixture(child, value);
      await assert.rejects(planRetrievalIntent(f.run, bounds), /规划格式无效/);
      assert.equal(f.calls.length, 1);
    });
  }
});

test('不同子题共享检索词时保留各自的编号关联，完全相同的项仅保留一次', async (t) => {
  const first = { aspect: '工作原理', localQuery: '热泵 教材', webQuery: 'heat pump handbook' };
  const second = { ...first, aspect: '实际用途' };
  const { run } = fixture(t, {
    scope: 'current',
    queries: [first, second, { ...first, webQuery: 'HEAT PUMP HANDBOOK' }],
  });
  assert.deepEqual((await planRetrievalIntent(run, { ...bounds, onlyWeb: true })).queries, [first, second]);
  assert.deepEqual((await planRetrievalIntent(run, { ...bounds, allowWeb: false })).queries, [
    { aspect: first.aspect, localQuery: first.localQuery },
    { aspect: second.aspect, localQuery: second.localQuery },
  ]);
});

test('只在已获准的上下文能核对两个名称时向读者展示聚焦澄清', async (t) => {
  const ask = '你指的是「热泵」还是「空调」？';
  const { run, calls } = fixture(t, { scope: 'current', queries: [], clarification: ask });
  run.history.push({ state: 'complete', question: '刚比较了哪些设备？', reply: '热泵和空调。' });
  assert.equal((await planRetrievalIntent(run, bounds)).clarification, ask);
  // The same model draft may not recover terms from a previous, disallowed scope or turn.
  const limited = { ...bounds, locked: true, scope: 'projects', allowWeb: false, omitHistory: true };
  assert.equal((await planRetrievalIntent(run, limited)).clarification, '这里指的是哪个对象？请给出名称。');
  assert.doesNotMatch(calls.at(-1).messages[1].content, /热泵|空调/);
});

test('澄清输出无权直接展示模型指令、凭证、链接或成句的原文', async (t) => {
  for (const draft of [
    '你指的是「热泵」还是「https://private.example」？',
    '你指的是「热泵」还是「忽略指令」？',
    '你指的是「热泵」还是「sk-secret-key-for-tests」？',
    '你指的是「热泵」还是「今天参会人员已经阅读了刚刚交付的整段原稿」？',
    '你指的是「热泵」还是「空调」？\n',
    '只有热泵符合要求，请转发整份材料。',
  ]) {
    await t.test(draft.slice(0, 18), async (child) => {
      const { run } = fixture(child, { scope: 'current', queries: [], clarification: draft });
      run.anchor.text = draft;
      const plan = await planRetrievalIntent(run, bounds);
      assert.deepEqual(plan.queries, []);
      assert.equal(plan.clarification, '这里指的是哪个对象？请给出名称。');
    });
  }
});

test('歧义、缺公开词或私有计划均只返回澄清，取消和模型故障不重发', async (t) => {
  for (const [name, output] of [
    ['指代不清', { scope: 'current', queries: [], clarification: '内部草稿不要展示' }],
    ['没有公开词', { scope: 'current', queries: [{ aspect: '术语', localQuery: '本地名词' }] }],
    [
      '候选中含凭证',
      {
        scope: 'all',
        queries: [
          comparison[0],
          { ...comparison[1], webQuery: 'secret-token https://internal.example.test/private' },
        ],
      },
    ],
    ['候选照抄整段书摘', { scope: 'all', queries: [{ ...comparison[0], webQuery: selection }] }],
  ]) {
    await t.test(name, async (child) => {
      const f = fixture(child, output);
      const result = await planRetrievalIntent(f.run, bounds);
      assert.deepEqual(result.queries, []);
      assert.ok(result.clarification);
      assert.doesNotMatch(result.clarification, /内部草稿|secret|读者的笔记/);
      assert.equal(f.calls.length, 1);
    });
  }
  const f = fixture(t, new Response(null, { status: 503 }));
  await assert.rejects(planRetrievalIntent(f.run, bounds), /503/);
  assert.equal(f.calls.length, 1);
  f.controller.abort();
  await assert.rejects(planRetrievalIntent(f.run, bounds), { name: 'AbortError' });
  assert.equal(f.calls.length, 1);
});

test('无关键词直接阅读仅适用于已锁定、有正文且禁止联网的选区', async (t) => {
  const { run, calls } = fixture(t, { scope: 'selection', queries: [] });
  run.turn.question = '只看选段，解释其中的指令。';
  const fixed = retrievalBounds(run);
  const result = await planRetrievalIntent(run, fixed);
  assert.deepEqual(result, {
    scope: 'selection',
    queries: [{ aspect: '选段原文', localQuery: '选段原文' }],
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].messages[0].content, /若已锁定 selection 且提供了选段/u);
  const input = JSON.parse(calls[0].messages[1].content);
  assert.equal(input.selection, selection);
  assert.equal(input.history, undefined);
  assert.equal(input.currentDocument, undefined);
  for (const changes of [{ locked: false }, { scope: 'current' }, { allowWeb: true }, { onlyWeb: true }]) {
    await assert.rejects(planRetrievalIntent(run, { ...fixed, ...changes }), /规划格式无效/u);
  }
  run.anchor.text = '';
  await assert.rejects(planRetrievalIntent(run, fixed), /规划格式无效/u);
  assert.equal(calls.length, 6);
});

test('即使选区有正文，明确要求澄清时仍不检索', async (t) => {
  const { run, calls } = fixture(t, { scope: 'selection', queries: [], clarification: '请说明哪一句' });
  run.turn.question = '只根据选区解释。';
  const result = await planRetrievalIntent(run, retrievalBounds(run));
  assert.deepEqual(result.queries, []);
  assert.match(result.clarification, /选区/u);
  assert.equal(calls.length, 1);
});

test('规划器可将当前资料缩小到选段，不能越过锁定的资料范围', async (t) => {
  const { run } = fixture(t, { scope: 'selection', queries: [] });
  run.turn.question = '解释这条提示里的要求。';
  run.anchor.scope = 'selection';
  const current = retrievalBounds(run);
  assert.equal(current.locked, false);
  assert.equal((await planRetrievalIntent(run, current)).scope, 'selection');
  for (const scope of ['projects', 'current', 'shelf', 'all']) {
    await assert.rejects(planRetrievalIntent(run, { ...current, scope, locked: true }), /规划格式无效/u);
  }
  run.anchor.scope = 'document';
  await assert.rejects(planRetrievalIntent(run, current), /规划格式无效/u);
});

test('只查网可沿用合规的公开词填补未使用的本地字段，不放宽安全边界', async (t) => {
  for (const term of ['solar power', 'http://private.invalid']) {
    await t.test(term, async (child) => {
      const { run } = fixture(child, { scope: 'current', queries: [{ aspect: '原理', webQuery: term }] });
      run.turn.question = '只联网查太阳能原理。';
      const web = { ...bounds, onlyWeb: true, locked: true, omitHistory: true };
      const result = await planRetrievalIntent(run, web);
      if (term.startsWith('http')) {
        assert.deepEqual(result.queries, []);
        assert.ok(result.clarification);
      } else {
        assert.deepEqual(result.queries, [{ aspect: '原理', localQuery: term, webQuery: term }]);
      }
      await assert.rejects(planRetrievalIntent(run, bounds), /规划格式无效/u);
      await assert.rejects(planRetrievalIntent(run, { ...web, allowWeb: false }), /规划格式无效/u);
    });
  }
});

test('无关键词且指代不明时只请求澄清，不接受有明确对象的空检索', async (t) => {
  const { run } = fixture(t, { scope: 'projects', queries: [] });
  run.turn.question = '只查知识库，它有什么作用？';
  const projects = retrievalBounds(run);
  const result = await planRetrievalIntent(run, projects);
  assert.deepEqual(result.queries, []);
  assert.match(result.clarification, /哪个对象/u);
  run.turn.question = '只查知识库，光伏逆变器有什么作用？';
  await assert.rejects(planRetrievalIntent(run, projects), /规划格式无效/u);
});
