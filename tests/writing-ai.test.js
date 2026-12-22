import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWriting } from '../src/main/bootstrap/writing.js';
import { runWriting } from '../src/main/ai/graphs/writing.ts';
import { configureModelMetrics, flushMetrics } from '../src/main/ai/observability/metrics.ts';
import { prompt, promptMetadata } from '../src/main/ai/prompts/index.ts';
import { agentTools, toolSpecs, writingSearchTool } from '../src/main/ai/tools/registry.ts';

const search = (source, query) => ({ name: 'writing_search', arguments: JSON.stringify({ source, query }) });
function response({
  text = [],
  calls = [],
  stop = calls.length ? 'tool_calls' : 'stop',
  interrupted = false,
}) {
  const deltas = text.map((content) => ({ content }));
  if (calls.length)
    deltas.push({
      tool_calls: calls.map((fn, index) => ({ index, id: 'req' + index, function: fn })),
    });
  const events = deltas.map(
    (delta, i) =>
      'data: ' +
      JSON.stringify({
        choices: [{ delta, finish_reason: i === deltas.length - 1 ? stop : null }],
        usage: { prompt_tokens: 34, completion_tokens: 4 },
      }) +
      '\n\n',
  );
  return new Response(events.join('') + (interrupted ? '' : 'data: [DONE]\n\n'), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

// 通过真实 LangChain 适配器与 SSE 解析器，替换所有网络传输。
function fixture(t, answers, mode = 'off') {
  const original = process.env;
  process.env = {
    ...original,
    READING_WRITING_DISABLED: '0',
    READING_LANGSMITH_MODE: mode,
    LANGSMITH_PROJECT: 'writing-fixture',
    LANGSMITH_API_KEY: 'trace-synthetic-key',
    DEEPSEEK_BASE_URL: 'https://writing.invalid',
    DEEPSEEK_API_KEY: 'model-synthetic-key',
    DEEPSEEK_MODEL: 'writing-fixture',
  };
  const requests = [],
    other = [],
    calls = [],
    deltas = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) !== 'https://writing.invalid/chat/completions') {
      other.push(String(url));
      return new Response('{}');
    }
    requests.push(JSON.parse(init.body));
    const reply = answers.shift();
    if (!reply) throw Error('意外重发');
    return response(reply);
  });
  t.after(async () => {
    try {
      await flushMetrics();
      assert.deepEqual(other, []);
      assert.doesNotMatch(JSON.stringify(requests), /synthetic-key|PRIVATE_FIELD/u);
    } finally {
      process.env = original;
    }
  });
  const controller = new AbortController();
  const input = {
    action: 'discuss',
    question: '我想从等回信写起。',
    title: '一封信',
    body: '',
    partner: { name: '旧友', soul: '听听作者的理由。{{question}}', profile: 'PRIVATE_FIELD' },
    history: [{ name: '明辨', question: '等谁的信？', reply: '是作者的信吗？', id: 'PRIVATE_FIELD' }],
    materials: [{ title: '已授权', text: '夏至的一天', path: 'PRIVATE_FIELD' }],
    sources: [],
    signal: controller.signal,
    async search(source, query) {
      calls.push([source, query]);
      return [{ title: '信箱', text: '门上有一块铜牌', id: 'PRIVATE_FIELD' }];
    },
    async onText(delta) {
      deltas.push(delta);
    },
  };
  return { input, controller, requests, calls, deltas };
}

test('063 AC-1 单人澄清只发起一次请求，使用当次伙伴与本篇可见内容，串行交付增量', async (t) => {
  const f = fixture(t, [{ text: ['你等的', '是谁？'] }]);
  let busy = false;
  f.input.onText = async (delta) => {
    assert.equal(busy, false);
    busy = true;
    await Promise.resolve();
    f.deltas.push(delta);
    busy = false;
  };
  const result = await runWriting(f.input);
  assert.deepEqual(result, { text: '你等的是谁？', truncated: false });
  assert.deepEqual(f.deltas, ['你等的', '是谁？']);
  assert.equal(f.requests.length, 1);
  const req = f.requests[0];
  assert.deepEqual(req.tools, []);
  assert.equal(req.tool_choice, 'none');
  assert.deepEqual(
    req.messages.map((m) => m.role),
    ['system', 'user'],
  );
  assert.equal(
    req.messages[0].content,
    prompt('writing.discuss', {
      persona: JSON.stringify({ name: '旧友', soul: '听听作者的理由。{{question}}' }),
    }),
  );
  assert.deepEqual(JSON.parse(req.messages[1].content), {
    question: f.input.question,
    title: '一封信',
    body: '',
    history: [{ question: '等谁的信？', reply: '是作者的信吗？', name: '明辨' }],
    materials: [{ title: '已授权', text: '夏至的一天' }],
  });
});

test('063 AC-1、064 AC-2、065 AC-2 起稿和两种改稿各用独立模板，只接收宿主筛出的材料', async (t) => {
  const f = fixture(t, [
    { text: ['等信的第一天。\n\n', '门外落了雪。'] },
    { text: ['飘了雪。'] },
    { text: ['下雪了。'] },
  ]);
  const base = { ...f.input, question: '', sources: ['shelf', 'works'] };
  const { text: body } = await runWriting({ ...base, action: 'draft' });
  assert.equal(body, '等信的第一天。\n\n门外落了雪。');
  await assert.rejects(runWriting({ ...base, action: 'suggest' }), /选中/);
  const edit = { ...base, body, selection: '落了雪。' };
  assert.equal((await runWriting({ ...edit, action: 'suggest' })).text, '飘了雪。');
  assert.equal((await runWriting({ ...edit, action: 'rewrite' })).text, '下雪了。');
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.calls, []);
  for (const [i, action] of ['draft', 'suggest', 'rewrite'].entries()) {
    const req = f.requests[i];
    assert.deepEqual(req.tools, []);
    assert.equal(req.tool_choice, 'none');
    assert.equal(
      req.messages[0].content,
      prompt('writing.' + action, {
        persona: JSON.stringify({ name: '旧友', soul: '听听作者的理由。{{question}}' }),
      }),
    );
    const data = JSON.parse(req.messages[1].content);
    assert.equal(data.selection, i ? '落了雪。' : undefined);
    assert.equal(data.body, i ? body : '');
  }
});

test('063 AC-2 取消、截断、断流都不重发。已有文字留给应用，保存失败立即中止', async (t) => {
  const f = fixture(t, [
    { text: ['第一段', '第二段'] },
    { text: ['未完'], stop: 'length' },
    { text: ['刚写到'], interrupted: true },
    { text: ['不可保存', '不可通知'] },
  ]);
  const run = { ...f.input, action: 'draft' };
  await assert.rejects(
    runWriting({
      ...run,
      onText: async (delta) => {
        f.deltas.push(delta);
        f.controller.abort();
      },
    }),
    { name: 'AbortError' },
  );
  assert.deepEqual(f.deltas, ['第一段']);
  const next = { ...run, signal: new AbortController().signal };
  assert.deepEqual(await runWriting(next), { text: '未完', truncated: true });
  await assert.rejects(runWriting(next), /未能完成/);
  let saves = 0;
  await assert.rejects(
    runWriting({
      ...next,
      onText: async () => {
        saves++;
        throw Error('保存失败');
      },
    }),
    /保存失败/,
  );
  assert.equal(saves, 1);
  assert.equal(f.requests.length, 4);
  assert.deepEqual(f.deltas, ['第一段', '未完', '刚写到']);
});

for (const mode of ['off', 'metrics', 'full']) {
  test('063 AC-3 ' + mode + ' 下正文不进入追踪，模型版本与用量仅写入本机指标', async (t) => {
    const f = fixture(t, [{ text: ['写作样稿'] }], mode);
    const directory = await mkdtemp(join(tmpdir(), 'writing-metrics-'));
    configureModelMetrics(directory);
    try {
      await runWriting({ ...f.input, action: 'draft' });
      await flushMetrics();
      const value = await readFile(join(directory, 'model-metrics.jsonl'), 'utf8');
      assert.doesNotMatch(value, /PRIVATE_FIELD|写作样稿|等回信|synthetic-key|旧友|夏至|明辨/);
      const metric = JSON.parse(value);
      assert.equal(metric.phase, 'writing_draft');
      assert.equal(metric.promptHash, promptMetadata('writing.draft').sha256);
      assert.equal(metric.inputTokens, 34);
      assert.equal(metric.outputTokens, 4);
      assert.equal(f.requests.length, 1);
    } finally {
      configureModelMetrics();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test('065 AC-1 写作工具只出现在获准的写作请求中，保留阅读与试用工具名单', () => {
  const tool = writingSearchTool(['shelf', 'works']);
  assert.equal(tool.name, 'writing_search');
  assert.equal(tool.description, prompt('tools.writing_search'));
  assert.deepEqual(tool.parameters.properties.source.enum, ['shelf', 'works']);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(Object.keys(agentTools), ['search', 'list', 'read', 'recall', 'webSearch']);
  assert.ok(!toolSpecs.some((entry) => entry.name === tool.name));
});

test('065 AC-1 只读工具按来源搜索，最多三轮，查询去重，不向窗口传工具前言', async (t) => {
  const f = fixture(
    t,
    [
      { text: ['隐藏的工具前言'], calls: [search('shelf', '一封信'), search('shelf', '一封信')] },
      { calls: [search('works', '回信')] },
      { calls: [search('shelf', '铜牌')] },
      { text: ['有一块', '铜牌。'] },
    ],
    'full',
  );
  assert.deepEqual(await runWriting({ ...f.input, sources: ['shelf', 'works'] }), {
    text: '有一块铜牌。',
    truncated: false,
  });
  assert.deepEqual(f.deltas, ['有一块', '铜牌。']);
  assert.deepEqual(f.calls, [
    ['shelf', '一封信'],
    ['works', '回信'],
    ['shelf', '铜牌'],
  ]);
  assert.equal(f.requests.length, 4);
  assert.deepEqual(
    f.requests.map((r) => r.tool_choice),
    ['auto', 'auto', 'auto', 'none'],
  );
  assert.deepEqual(f.requests.at(-1).tools, []);
  const [tool] = f.requests[0].tools;
  assert.deepEqual(tool.function.parameters.properties.source.enum, ['shelf', 'works']);
  const data = f.requests[1].messages;
  assert.equal(data[2].role, 'assistant');
  assert.deepEqual(
    data.slice(3).map((m) => m.tool_call_id),
    ['req0', 'req1'],
  );
  assert.deepEqual(JSON.parse(data[4].content), { duplicateOf: 'req0' });
  assert.deepEqual(JSON.parse(data[3].content), [{ title: '信箱', text: '门上有一块铜牌' }]);
  assert.doesNotMatch(JSON.stringify(f.requests), /隐藏的工具前言/);
});

test('065 AC-1 旧讨论、未授权资料、联网和非法参数都不能触发读取。写作模型不能改稿或发布', async (t) => {
  const invalid = [
    search('daily', '私人片段'),
    search('shelf', '  '),
    { name: 'recall', arguments: '{"round":1}' },
    { name: 'writing_search', arguments: '{"query":"信","source":"shelf","path":"private"}' },
    { name: 'webSearch', arguments: '{"query":"公开词"}' },
    { name: 'publish', arguments: '{}' },
  ];
  const f = fixture(
    t,
    invalid.map((call) => ({ calls: [search('shelf', '信'), call] })),
  );
  const reasons = [/未授权该来源/, /参数无效/, /工具不可用/, /参数无效/, /工具不可用/, /工具不可用/];
  for (let i = 0; i < invalid.length; i++) {
    await assert.rejects(runWriting({ ...f.input, sources: ['shelf'] }), reasons[i]);
  }
  assert.equal(f.requests.length, invalid.length);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.deltas, []);
});

test('065 AC-1 起稿时的意外工具调用、超额检索及不完整参数都不会触发查阅或重发', async (t) => {
  const lookup = search('shelf', '信箱');
  const f = fixture(t, [
    { calls: [lookup] },
    { calls: Array.from({ length: 7 }, () => lookup) },
    { calls: [{ ...lookup, arguments: lookup.arguments.slice(0, -1) }] },
  ]);
  const run = { ...f.input, sources: ['shelf'] };
  await assert.rejects(runWriting({ ...run, action: 'draft' }), /无法执行/);
  await assert.rejects(runWriting(run), /上限/);
  await assert.rejects(runWriting(run), /参数无效/);
  await assert.rejects(runWriting({ ...run, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.deltas, []);
});

test('065 AC-2 查阅期间撤权，结果不得发给下一次模型请求', async (t) => {
  const f = fixture(t, [{ calls: [search('work', '信箱')] }]);
  let valid = true;
  await assert.rejects(
    runWriting({
      ...f.input,
      sources: ['work'],
      async validate() {
        if (!valid) throw Error('已撤权');
      },
      async search(...args) {
        valid = false;
        return f.input.search(...args);
      },
    }),
    /已撤权/,
  );
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.deltas, []);
});

test('063/065 从写作服务到模拟 SSE，先保存再通知，按篇审批和撤权同时约束素材及依赖的回复', async (t) => {
  const f = fixture(
    t,
    [
      { calls: [search('shelf', '铜牌')] },
      { text: ['书里写的是', '青铜门牌。'] },
      { text: ['雪停了。', '她在等信。'] },
      { text: ['她在等一封刻有铜牌图案的信。'] },
      { text: ['“等”字可以保留。'] },
      { text: ['她等那封信。'] },
    ],
    'full',
  );
  const home = await mkdtemp(join(tmpdir(), 'writing-offline-'));
  const document = 'a'.repeat(64);
  const app = createWriting({
    home,
    library: {
      async list() {
        return {
          items: [{ id: document, title: '门外', kind: 'pdf', importedAt: '2026-12-15T00:00:00.000Z' }],
        };
      },
    },
    portable: { allowsDocument: (origin, id) => origin === '' && id === document },
    shelf: {
      async search(query, options) {
        assert.equal(query, '铜牌');
        assert.deepEqual(options.allowedDocuments, [document]);
        return [{ kind: 'library', document, page: 3, text: '牌子刻着私信密码。' }];
      },
    },
    companionRegistry: {
      get() {
        return { name: '旧友', soul: '留意意象。', version: 1 };
      },
    },
    modelSettings: { ready: Promise.resolve() },
  });
  try {
    assert.ok(app);
    app.sources(['shelf']);
    let work = app.create({ title: '信箱' });
    const { id } = work;
    const updates = [];
    async function ask(action, question, selection) {
      work = await app.ask(
        { id, version: work.version, action, question, partnerId: 'writer', selection },
        (event) => {
          const saved = app.get(id).turns.at(-1);
          updates.push([event.reply, saved.reply, event.state, saved.state]);
        },
      );
      assert.equal(work.turns.at(-1).state, 'complete');
    }
    await ask('discuss', '只查书架，说说门牌。');
    assert.equal(work.materials[0].approved, false);
    assert.match(JSON.stringify(f.requests[1]), /私信密码/u);
    assert.doesNotMatch(JSON.stringify(f.requests), new RegExp(document));
    await ask('draft', '写一篇等信的微型小说。');
    assert.equal(work.body, '雪停了。她在等信。');
    assert.doesNotMatch(JSON.stringify(f.requests[2]), /青铜门牌|私信密码/u);

    const key = work.materials[0].id;
    const selection = { start: 4, end: 9, exact: true, text: '她在等信。' };
    work = await app.change({ id, version: work.version, op: 'approve', key });
    await ask('suggest', '给一个具体的写法。', selection);
    assert.match(JSON.stringify(f.requests[3]), /青铜门牌/u);
    assert.match(JSON.stringify(f.requests[3]), /私信密码/u);
    assert.equal(work.body, '雪停了。她在等信。');
    await ask('discuss', '只看选区，“等”字如何？', selection);
    const request = f.requests[4];
    assert.deepEqual(request.tools, []);
    assert.deepEqual(JSON.parse(request.messages[1].content), {
      title: '',
      body: '',
      selection: selection.text,
      question: '只看选区，“等”字如何？',
      materials: [],
      history: [],
    });
    work = await app.change({ id, version: work.version, op: 'revoke', key });
    await ask('rewrite', '换种说法。', selection);
    assert.equal(work.body, '雪停了。她等那封信。');
    assert.doesNotMatch(JSON.stringify(f.requests[5]), /铜牌|门牌|私信密码/u);
    assert.equal(f.requests.length, 6);
    assert.ok(updates.some(([reply]) => reply === '雪停了。'));
    for (const [reply, saved, state, current] of updates) {
      assert.equal(reply, saved);
      assert.equal(state, current);
    }
  } finally {
    app?.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('102 AC-4 仅授权工作笔记时写作请求明确单一来源，流式协议不进入草稿', async (t) => {
  const f = fixture(t, [
    { calls: [search('work', '合成项目 设计')] },
    { text: ['可用。<｜', '｜DSML｜｜ calls>private</｜｜DSML｜｜ calls>', '但需核实。'] },
  ]);
  const result = await runWriting({ ...f.input, sources: ['work'] });
  assert.match(f.requests[0].messages[0].content, /只允许以下 source 值：\["work"\]/u);
  assert.deepEqual(f.calls, [['work', '合成项目 设计']]);
  assert.equal(result.text, '可用。但需核实。');
  assert.equal(f.deltas.join(''), result.text);
});
