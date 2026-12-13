import assert from 'node:assert/strict';
import test from 'node:test';
import { planRetrievalIntent } from '../src/main/ai/chains/retrieval-intent.ts';
import { prepareDesktop, preparePortable } from '../src/main/ai/graphs/context.ts';
import { interpretQuestion, retrievalBounds } from '../src/main/ai/graphs/intent-policy.ts';
import { routeQuestion } from '../src/main/ai/graphs/routing.ts';
import { noDiscussionTrace } from '../src/main/discussion-telemetry.ts';
import { createPortableRag } from '../src/main/portable-rag.js';

const origin = { id: 'current', title: '原书标题', kind: 'pdf' };
const other = { id: 'other', title: '外书标题', kind: 'txt' };
const off = { current: false, shelf: false, work: false, viewpoints: false, daily: false, inbox: false };
const query = { aspect: '进取心', localQuery: '动力' };
const reflect = { scope: 'current', discussion: 'reflect', queries: [] };
const history = (count = 12) =>
  Array.from({ length: count }, (_, index) => ({
    question: '此前的问题-' + (index + 1),
    reply:
      index === 0
        ? '**明辨** 最初判断'
        : index === 8
          ? '**问川** 改口，因为带新人'
          : '原来的答复-' + (index + 1),
    state: 'complete',
    sources: [],
  }));
function fixture(plan = reflect, sources = off) {
  const calls = [];
  const run = {
    item: origin,
    anchor: { text: '知足者富。', page: 1, scope: 'selection', sourcePrefix: '相邻禁用原文' },
    companions: {
      preferences: { sources: { ...off, ...sources } },
      profiles: [{ id: 'test', name: '博远', description: '类比', promptId: 'hidden' }],
    },
    history: history(),
    turn: { question: '你怎么看当时的分歧？', reply: '', sources: [] },
    tracing: noDiscussionTrace,
    signal: new AbortController().signal,
    async planIntent() {
      return plan;
    },
    progress() {},
    async publish() {},
    library: {
      async list() {
        calls.push('list');
        return { items: [origin, other] };
      },
    },
    shelf: {
      async search(q, options) {
        calls.push({ kind: 'shelf', q, options });
        return [origin, other].map(({ id, title }) => ({
          kind: 'library',
          document: id,
          title,
          text: title + '的内容',
        }));
      },
      async searchBook() {
        assert.fail('不应查全书');
      },
    },
    projects: {
      async search(q, project, overview, signal, hint, active) {
        calls.push({ kind: 'project', active });
        const hits = [
          '10-Projects/X/a.md',
          '20-Areas/观点/有出处.md',
          '10-Projects/X/观点/旧观点.md',
          'Daily/日记.md',
          '00-Inbox/收件箱.md',
          '10-Projects/X/讨论/他人的话.md',
          '20-Areas/阅读/书籍/X/讨论/其他标注.md',
          'Daily/../绕过.md',
          undefined,
        ].map((path, index) => ({
          kind: 'project',
          path,
          title: '笔记-' + index,
          text: '合成记录-' + index,
        }));
        return { hits };
      },
    },
  };
  return { run, calls };
}

function planner(t, output) {
  const previous = process.env;
  process.env = {
    ...previous,
    DEEPSEEK_API_KEY: 'synthetic',
    DEEPSEEK_BASE_URL: 'https://context.invalid/v1',
  };
  t.after(() => {
    process.env = previous;
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://context.invalid/v1/chat/completions');
    requests.push(JSON.parse(JSON.parse(options.body).messages.at(-1).content));
    const frame = { choices: [{ delta: { content: JSON.stringify(output) }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  return requests;
}

async function prepare(run) {
  Object.assign(run, await interpretQuestion(run));
  const route = await routeQuestion(run);
  assert.ok(['portable', 'desktop'].includes(route.kind));
  return route.kind === 'portable' ? preparePortable(run, route) : prepareDesktop(run, route);
}

test('024 AC-4/5 规划及直接讨论保留署名、第 1 与 9 轮原话，完全跳过检索', async (t) => {
  const { run, calls } = fixture();
  const requests = planner(t, reflect);
  run.planIntent = planRetrievalIntent;
  run.portable = { prepare: () => assert.fail('不应调用共享检索') };
  run.history[0].reply += '例'.repeat(2100) + '想法末尾';
  const prepared = await prepare(run);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].companions, [{ name: '博远', description: '类比' }]);
  assert.equal(requests[0].history.length, 12);
  assert.equal(requests[0].history[8].round, 9);
  assert.deepEqual(requests[0].allowedSources, off);
  assert.equal(prepared.history.length, 24);
  assert.equal(prepared.input.discussion, 'reflect');
  for (const view of [requests[0], prepared.request.messages]) {
    const text = JSON.stringify(view);
    assert.match(text, /明辨.+最初判断.+想法末尾.+问川.+带新人/u);
    assert.match(text, /知足者富/u);
    assert.doesNotMatch(text, /原书标题|相邻禁用原文|hidden/u);
  }
  assert.deepEqual(calls, []);
});

test('024 AC-4 超长对话按轮号回读，保留完成发言，撤销资料及未完成片段不出现在模型载荷', async (t) => {
  const { run } = fixture();
  run.turn.question = '第 1 轮和第九轮，谁提出了分歧？';
  run.history = history(80);
  for (const turn of run.history) turn.reply += '长'.repeat(1200);
  run.history[1].sources.push({ kind: 'project', path: 'Daily/曾授权.md' });
  run.history[1].reply = '已撤销的日记内容';
  run.history[2].reply = '隐藏的旧书';
  run.history[2].sources.push({ kind: 'library', document: other.id });
  run.history.at(-1).state = 'interrupted';
  run.history.at(-1).speeches = [
    { name: '求真', text: '完成的首位答复', state: 'complete' },
    { name: '明辨', text: '未完成的片段', state: 'interrupted' },
  ];
  const requests = planner(t, reflect);
  run.planIntent = planRetrievalIntent;
  const prepared = await prepare(run);
  assert.match(run.turn.searchNote, /回看/u);
  assert.ok(requests[0].history.length < 70);
  for (const view of [requests[0], prepared.request.messages]) {
    const text = JSON.stringify(view);
    assert.match(text, /最初判断.+带新人.+完成的首位答复/u);
    assert.doesNotMatch(text, /未完成的片段|撤销的日记内容|隐藏的旧书/u);
  }
});

test('024 AC-4 共享选段路径普通提问保留全部历史，限定来源时连规划也看不到历史或旁文', async (t) => {
  const plan = { discussion: 'explore', scope: 'selection', queries: [query] };
  const requests = planner(t, plan);
  for (const locked of [false, true]) {
    const { run, calls } = fixture();
    run.portable = createPortableRag({ list: () => assert.fail('选段不能打开书架') }, {});
    if (locked) run.turn.question = '只看选段，解释这里的“富”。';
    run.planIntent = planRetrievalIntent;
    const prepared = await prepare(run);
    assert.equal(prepared.history.length, locked ? 0 : 24);
    assert.equal(run.retrievalPlan.discussion, locked ? undefined : 'explore');
    for (const payload of [requests.at(-1), prepared.request.messages]) {
      const text = JSON.stringify(payload);
      assert.doesNotMatch(text, /相邻禁用原文/u);
      assert.equal(text.includes('最初判断'), !locked);
      assert.match(text, /知足者富/u);
    }
    assert.deepEqual(calls, []);
  }
});

test('024 AC-5 未声明直接讨论、锁定来源、请求查证、页码和联网时不能让空查询绕过取证', async (t) => {
  const { run } = fixture();
  planner(t, reflect);
  for (const question of [
    '只看选段。',
    '这句话是否属实？',
    '请给出页码。',
    '请上网查认知偏差。',
    '列出原题。',
  ]) {
    run.turn.question = question;
    await assert.rejects(planRetrievalIntent(run, retrievalBounds(run)), /规划格式无效/u);
  }
  delete run.companions;
  run.turn.question = '你怎么想？';
  await assert.rejects(planRetrievalIntent(run, retrievalBounds(run)), /规划格式无效/u);
});

test('036 AC-1 锁定选段时冲突的 reflect 不能跳过取证或触发重复规划', async (t) => {
  const requests = planner(t, { scope: 'selection', discussion: 'reflect', queries: [query, query] });
  for (const portable of [false, true]) {
    const { run, calls } = fixture();
    run.turn.question = '仅根据选段，解释这里的“富”。';
    run.planIntent = planRetrievalIntent;
    if (portable) run.portable = createPortableRag({ list: () => assert.fail('选段不能打开书架') }, {});
    const prepared = await prepare(run);
    assert.deepEqual(run.retrievalPlan, { scope: 'selection', queries: [query] });
    assert.equal(run.webIntent.kind, 'none');
    assert.deepEqual(prepared.history, []);
    assert.deepEqual(
      run.turn.sources.map((s) => s.text),
      [run.anchor.text],
    );
    assert.deepEqual(calls, []);
    for (const payload of [requests.at(-1), prepared.request.messages]) {
      assert.doesNotMatch(JSON.stringify(payload), /最初判断|相邻禁用原文/u);
      assert.match(JSON.stringify(payload), /知足者富/u);
    }
  }
  assert.equal(requests.length, 2);
});

test('036 AC-1 规划冲突不能扩大来源或接受不完整、含联网词的计划', async (t) => {
  const { run, calls } = fixture();
  run.turn.question = '只看选段，解释这里的“富”。';
  const fixed = retrievalBounds(run);
  const plan = { scope: 'selection', discussion: 'reflect', queries: [query] };
  const output = { ...plan };
  planner(t, output);
  const reject = (context = run, bounds = fixed) =>
    assert.rejects(planRetrievalIntent(context, bounds), /规划格式无效/u);
  for (const change of [
    { scope: 'current' },
    { locked: false },
    { omitHistory: false },
    { allowWeb: true },
    { onlyWeb: true },
  ])
    await reject(run, { ...fixed, ...change });
  for (const change of [{ scope: 'document' }, { scope: undefined }, { text: '  ' }])
    await reject({ ...run, anchor: { ...run.anchor, ...change } });
  await reject({ ...run, companions: undefined });
  for (const change of [
    { scope: 'projects' },
    { queries: [] },
    { queries: [{ ...query, localQuery: ' ' }] },
    { queries: [query, { ...query, webQuery: '动力' }] },
    { queries: [{ ...query, unexpected: true }] },
    { clarification: '这是什么意思？' },
  ]) {
    Object.assign(output, plan, change);
    await reject();
  }
  assert.deepEqual(calls, []);
});

test('024 AC-6 主动查阅按目录区分已授权笔记与其他讨论，关闭全部时只看选段', async () => {
  for (const [source, expected] of [
    ['work', ['10-Projects/X/a.md']],
    ['viewpoints', ['20-Areas/观点/有出处.md', '10-Projects/X/观点/旧观点.md']],
    ['daily', ['Daily/日记.md']],
    ['inbox', ['00-Inbox/收件箱.md']],
    ['', []],
  ]) {
    const preferences = source ? { ...off, [source]: true } : off;
    const { run, calls } = fixture({ scope: 'all', queries: [query] }, preferences);
    const prepared = await prepare(run);
    assert.deepEqual(calls, source ? [{ kind: 'project', active: preferences }] : []);
    assert.deepEqual(
      run.turn.sources
        .filter((s) => s.kind === 'project')
        .map((s) => s.path)
        .sort(),
      expected.sort(),
    );
    assert.doesNotMatch(JSON.stringify(prepared.request.messages), /其他标注|绕过|他人的话/u);
    if (!source) assert.equal(run.turn.sources[0].text, run.anchor.text);
  }
});

test('024 AC-6 书架和当前书分别授权，联合检索把范围传到适配器并复核返回结果', async () => {
  for (const source of ['current', 'shelf']) {
    const { run, calls } = fixture({ scope: 'all', queries: [query] }, { work: true, [source]: true });
    await prepare(run);
    const expected = source === 'current' ? origin : other;
    const search = calls.find((call) => call.kind === 'shelf');
    assert.deepEqual(search.options.allowedDocuments, [expected.id]);
    assert.equal(calls.includes('list'), source === 'shelf');
    const library = run.turn.sources.filter((s) => s.kind === 'library' && s.text !== run.anchor.text);
    assert.deepEqual(
      library.map((s) => s.document),
      [expected.id],
    );
  }
});

test('024 AC-6 明确查阅遵守设备授权，不受自动取证开关干预，不能带历史', async () => {
  const { run, calls } = fixture({ discussion: 'explore', scope: 'all', queries: [query] });
  run.turn.question = '只查知识库里的动力笔记。';
  const prepared = await prepare(run);
  assert.equal(run.retrievalPlan.scope, 'projects');
  assert.equal(run.retrievalPlan.discussion, undefined);
  assert.deepEqual(calls, [{ kind: 'project', active: undefined }]);
  assert.equal(prepared.history.length, 0);
});

test('024 AC-10 长历史中未被选中的私密代号仍受公开查询校验', async (t) => {
  const { run } = fixture();
  run.turn.question = '请上网查电池材料。';
  run.publicWeb = { enabled: async () => true };
  run.history[0].reply = '内部代号 Wisteria。' + '旧内容'.repeat(9400);
  const requests = planner(t, { scope: 'current', queries: [{ ...query, webQuery: 'Wisteria 电池' }] });
  const plan = await planRetrievalIntent(run, retrievalBounds(run));
  assert.doesNotMatch(JSON.stringify(requests[0]), /Wisteria/);
  assert.deepEqual(plan.queries, []);
  assert.ok(plan.clarification);
});

test('024 AC-6 批准的关键词直达唯一网页查询，不改写、不再调用意图模型，保留原问', async () => {
  const { run, calls } = fixture();
  const approved = '成长动机 实证研究';
  run.turn.action = 'web';
  run.companions.approvedQuery = approved;
  run.companions.originalQuestion = run.turn.question;
  run.planIntent = () => assert.fail('读者批准的关键词不能由模型重新规划');
  run.publicWeb = { enabled: async () => true };
  Object.assign(run, await interpretQuestion(run));
  assert.deepEqual(run.retrievalPlan.queries, [
    { aspect: run.turn.question, localQuery: approved, webQuery: approved },
  ]);
  const route = await routeQuestion(run);
  assert.equal(route.kind, 'web_only');
  assert.equal(route.webQuery, approved);
  assert.deepEqual(calls, []);
});

test('024 AC-6 批准搜索仍受设备开关、原问、操作类型、受限本地和全历史公开性检查约束', async () => {
  for (const variant of ['disabled', 'origin', 'opaque', 'invite', 'local', 'declined', 'pilot', 'private']) {
    const { run } = fixture();
    run.turn.action = variant === 'invite' ? 'invite' : 'web';
    if (variant === 'declined') run.turn.question = '不要联网，先谈谈你的理解。';
    if (variant === 'local') run.turn.question = '只根据选段给我解释。';
    if (variant === 'pilot') run.selectionOnlyDocument = run.item.id;
    if (variant === 'private') run.history[0].reply = '内部代号 CRANE。';
    run.companions.approvedQuery = variant === 'private' ? 'CRANE 财务' : '成长动机 实证研究';
    if (variant !== 'opaque')
      run.companions.originalQuestion = variant === 'origin' ? '另一条提问' : run.turn.question;
    run.planIntent = () => assert.fail('无授权时不能规划其他检索');
    run.publicWeb = { enabled: async () => variant !== 'disabled' };
    Object.assign(run, await interpretQuestion(run));
    assert.deepEqual(run.retrievalPlan.queries, [], variant);
    assert.equal((await routeQuestion(run)).kind, 'clarification', variant);
  }
});

test('024 AC-4 请求回读的单轮本身超长时标明首尾片段，缺失引用来源的旧回复不进入上下文', async () => {
  const { run } = fixture();
  run.turn.question = '第一轮的原话是什么？';
  run.history[0].reply = '首段判断' + '长'.repeat(36_000) + '末段修正';
  run.history[3].reply = '未知来源的私密话题 [1]';
  const answer = await prepare(run);
  const text = JSON.stringify(answer.history);
  assert.match(text, /首段判断.+中段省略.+末段修正/u);
  assert.doesNotMatch(text, /未知来源的私密话题/u);
  assert.match(run.turn.searchNote, /第 1 轮仅回读首尾片段/u);
});

test('024 AC-5 旧入口不接受带人格的计划，未标明直接思考的空查询仍是无效计划', async (t) => {
  const { run } = fixture();
  planner(t, { scope: 'current', queries: [] });
  await assert.rejects(planRetrievalIntent(run, retrievalBounds(run)), /规划格式无效/u);
});
