import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { planRetrievalIntent } from '../src/main/ai/chains/retrieval-intent.ts';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createPortableRag } from '../src/main/portable-rag.js';
import { createDiscussionTelemetry } from '../src/main/discussion-telemetry.ts';
import { flushMetrics } from '../src/main/ai/observability/metrics.ts';
import { createPublicWebSearch } from '../src/main/infrastructure/public-web-search.ts';
import { prompt } from '../src/main/ai/prompts/index.ts';

const item = { id: 'book', kind: 'pdf', title: '合成读本' };
const selection = '一段私有读书摘录。';
const rawEvidence = [
  { title: '甲站气象词典', text: '大气河是输送水汽的狭长区域。这段正文来自一个公开的气象词典。' },
  { title: '乙站气象词典', text: '关于大气河的另一个候选页面，该段落并没有被最终回答引用。' },
];
const results = rawEvidence.map((entry, i) => ({
  title: entry.title,
  url: 'https://site' + i + '.example/climate',
  rerank_score: 3 - i,
  authority: 3,
  date: null,
  snippet: '仅用于排序的摘要',
  summary: '不能当作网页正文的摘要',
  content: '',
}));

async function fixture(
  t,
  {
    enabled = true,
    hits = results,
    mode = 'off',
    response,
    searchFetch,
    local = true,
    selectionOnlyDocument,
    readPage,
    planner,
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'reading-web-turn-'));
  const store = createDiscussionStore(root);
  const modelCalls = [],
    searchBodies = [],
    reads = [],
    traces = [],
    events = [],
    queue = [],
    activity = [];
  const previous = {};
  for (const [key, value] of Object.entries({
    DEEPSEEK_BASE_URL: 'https://model.invalid',
    DEEPSEEK_API_KEY: 'synthetic-generation-key',
    READING_LANGSMITH_MODE: mode,
    LANGSMITH_API_KEY: 'synthetic-tracing-key',
  })) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(async () => {
    await flushMetrics();
    for (const [key, val] of Object.entries(previous)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('api.smith.langchain.com')) {
      traces.push(...JSON.parse(Buffer.from(options.body).toString()).post);
      return Response.json({});
    }
    assert.equal(String(url), 'https://model.invalid/chat/completions');
    const request = JSON.parse(options.body);
    modelCalls.push(request);
    const input = JSON.parse(request.messages.at(-1).content);
    const isPlan = request.messages[0].content === prompt('discussion.retrieval_intent');
    activity.push({ stage: isPlan ? 'plan' : 'answer', input });
    const evidence = input.evidence;
    const number = evidence?.find((e) => e.kind === 'web')?.number ?? 1;
    const text = isPlan
      ? JSON.stringify(planner(input))
      : typeof response === 'function'
        ? response(input)
        : (response ?? '有依据的回答。[' + number + ']');
    const deltas = Array.isArray(text) ? text : [text];
    const frames = deltas
      .map(
        (content, i) =>
          'data: ' +
          JSON.stringify({
            choices: [{ delta: { content }, finish_reason: i === deltas.length - 1 ? 'stop' : null }],
          }) +
          '\n\n',
      )
      .join('');
    return new Response(frames + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const body = { pages: [selection + '相邻私有段落。'] };
  const bodyPath = join(root, 'book.json');
  await writeFile(bodyPath, JSON.stringify(body));
  const library = {
    bodyPath: () => bodyPath,
    info: async () => item,
    text: async () => {
      activity.push({ stage: 'body' });
      return { item, body };
    },
    list: async () => ({ items: [item] }),
  };
  const shelf = {
    search: async () => [],
    searchBook: async (_id, queries) => {
      activity.push({ stage: 'rag', queries: queries.map((entry) => entry.query) });
      return queries.map((query) => ({
        query: query.query,
        confident: true,
        sources: local
          ? [{ kind: 'library', title: item.title, document: item.id, text: selection, page: 1 }]
          : [],
      }));
    },
    bookHeadings: () => [],
  };
  const publicWeb = {
    enabled: async () => enabled,
    search: createPublicWebSearch({
      getApiKey: () => 'synthetic-search-key',
      searchFetch: async (url, options) => {
        assert.equal(String(url), 'https://api.deepseek.com/v1/tools/search');
        searchBodies.push(JSON.parse(options.body));
        assert.equal(options.headers.authorization, 'Bearer synthetic-search-key');
        activity.push({ stage: 'web' });
        return searchFetch
          ? searchFetch(options.signal, searchBodies.at(-1))
          : Response.json({ results: hits });
      },
      readPage: async (url, signal) => {
        reads.push(url);
        if (readPage) return readPage(url, signal);
        const page = rawEvidence[results.findIndex((result) => result.url === url)];
        return { finalUrl: url, ...page };
      },
    }),
  };
  const api = createDiscussions({
    publicWeb,
    ...(planner && { planIntent: planRetrievalIntent }),
    library,
    shelf,
    projects: {},
    store,
    selectionOnlyDocument,
    portable: createPortableRag(library, {}),
    telemetry: createDiscussionTelemetry(join(root, 'trace.jsonl')),
    sync: { enqueueDiscussion: (_, turn) => queue.push(turn.state) },
  });
  async function ask(
    question,
    { anchor = { scope: 'document' }, session, controller = new AbortController(), retryOf, onUpdate } = {},
  ) {
    session ??= await api.create(item.id, anchor);
    const saved = await api.ask(
      session.id,
      question,
      retryOf,
      (update) => {
        events.push(structuredClone(update));
        onUpdate?.(update);
      },
      controller.signal,
    );
    await flushMetrics();
    return saved;
  }
  return { ask, api, store, modelCalls, searchBodies, reads, traces, events, queue, activity };
}

for (const anchor of [{ scope: 'document' }, { page: 1, text: selection }]) {
  test(
    '明确要求的联网在' + (anchor.scope ? '全文' : '选区') + '讨论生效，仅已引网页进入持久化',
    async (t) => {
      const f = await fixture(t);
      const saved = await f.ask('请上网查大气河的定义', { anchor });
      const turn = saved.turns.at(-1);
      assert.equal(turn.state, 'complete', turn.error);
      assert.equal(f.modelCalls.length, 1);
      const { messages } = f.modelCalls[0];
      assert.deepEqual(messages[0], { role: 'system', content: prompt('discussion.web_answer') });
      assert.match(messages[0].content, /第一句直接解释.*该句旁引用/u);
      assert.match(messages[0].content, /省略与问题无关的书架/u);
      assert.match(messages[0].content, /仅在读者所问的要点确实缺少依据时说明具体缺口/u);
      const { evidence } = JSON.parse(messages.at(-1).content);
      assert.ok(evidence.some((source) => source.title === item.title && source.text.includes(selection)));
      assert.ok(evidence.some((source) => source.kind === 'web' && source.text.includes('输送水汽')));
      assert.equal(f.searchBodies.length, 1);
      assert.deepEqual(Object.keys(f.searchBodies[0]).sort(), ['count', 'need_content', 'query']);
      assert.match(f.searchBodies[0].query, /大气河/);
      assert.doesNotMatch(f.searchBodies[0].query, /请上网查|私有|合成读本/);
      assert.equal(f.reads.length, 2);
      const web = turn.sources.filter((s) => s.kind === 'web');
      assert.equal(web.length, 1);
      assert.equal(web[0].url, results[0].url);
      assert.match(web[0].contentHash, /^[a-f0-9]{64}$/);
      assert.ok(turn.reply.includes('[' + web[0].number + ']'));
      assert.doesNotMatch(JSON.stringify(f.events), /乙站|仅用于排序|不能当作网页正文/);
      assert.deepEqual((await f.store.read(saved.id)).turns.at(-1), JSON.parse(JSON.stringify(turn)));
      assert.deepEqual(f.queue, ['complete']);
      assert.deepEqual(f.traces, []);
    },
  );
}

test('弱证据、时效或上一轮联网不触发新请求，显式本地来源不接收上轮网页问答', async (t) => {
  const f = await fixture(t, { local: false });
  let saved = await f.ask('请联网搜索大气河的定义');
  const asked = f.searchBodies.length;
  assert.equal(asked, 1);
  for (const question of [
    '现在的定义是什么？',
    '搜索一下书架里的内容',
    '不要联网，查本书',
    '只依据本书，联网搜索大气河',
  ]) {
    saved = await f.ask(question, { session: saved });
    assert.equal(saved.turns.at(-1).state, 'complete', saved.turns.at(-1).error);
    assert.equal(f.searchBodies.length, asked);
  }
  assert.doesNotMatch(JSON.stringify(f.modelCalls.at(-1).messages), /甲站|乙站|有依据的回答/);
});

test('默认开关被关闭、没有公开词、受限试点均无网页出站', async (t) => {
  const f = await fixture(t, { enabled: false });
  const saved = await f.ask('请上网查大气河的定义');
  assert.match(saved.turns[0].reply, /已关闭/);
  assert.equal(f.searchBodies.length, 0);
  assert.equal(f.modelCalls.length, 0);
});
test('选区试点不执行搜索', async (t) => {
  const f = await fixture(t, { selectionOnlyDocument: item.id });
  const saved = await f.ask('请上网查大气河的定义', { anchor: { page: 1, text: selection } });
  assert.equal(saved.turns[0].state, 'complete', saved.turns[0].error);
  assert.equal(f.searchBodies.length, 0);
});
test('搜索词缺失时不从选区补全', async (t) => {
  const f = await fixture(t);
  const saved = await f.ask('去网上找资料', { anchor: { page: 1, text: selection } });
  assert.match(saved.turns[0].reply, /公开的搜索词/);
  assert.equal(f.searchBodies.length, 0);
  assert.equal(f.modelCalls.length, 0);
});

test('显式仅查网上时模型只能引用本轮网页，未查到正文时直接返回缺口', async (t) => {
  const f = await fixture(t, { hits: [] });
  const saved = await f.ask('只在网上搜索大气河的定义');
  assert.equal(f.searchBodies.length, 1);
  assert.equal(f.modelCalls.length, 0);
  assert.equal(f.reads.length, 0);
  assert.deepEqual(saved.turns[0].sources, []);
  assert.match(saved.turns[0].reply, /候选|没有/);
});

test('无效编号不进入界面，受支持段落与网页引用一起落盘', async (t) => {
  const f = await fixture(t, { response: ['有效段落。[2]\n', '\n虚构出处。[99]'] });
  const saved = await f.ask('请上网查大气河的定义');
  assert.equal(saved.turns[0].reply, '有效段落。[2]');
  assert.match(saved.turns[0].searchNote, /省略/);
  for (const event of f.events.filter((e) => e.turn?.reply)) {
    assert.doesNotMatch(event.turn.reply, /虚构/);
    assert.ok(event.turn.sources.some((s) => s.number === 2));
  }
});

for (const mode of ['metrics', 'full']) {
  test('实际模拟接收端检查联网工具的 ' + mode + ' 载荷', async (t) => {
    const f = await fixture(t, { mode });
    await f.ask('请上网查大气河的定义');
    const wire = JSON.stringify(f.traces);
    assert.ok(f.traces.some((s) => s.name === 'search_public_web'));
    assert.doesNotMatch(
      wire,
      /synthetic-search-key|synthetic-generation-key|synthetic-tracing-key|不能当作网页正文/,
    );
    if (mode === 'metrics') assert.doesNotMatch(wire, /大气河|私有|甲站|乙站|site0\.example/);
    else assert.match(wire, /大气河/);
  });
}

test('取消正文读取后保留 cancelled 终态，重试另建轮次且不重播旧轮', async (t) => {
  const controller = new AbortController();
  let attempts = 0;
  const f = await fixture(t, {
    readPage: async (url, signal) => {
      if (++attempts === 1) {
        controller.abort();
        signal.throwIfAborted();
      }
      return { finalUrl: url, ...rawEvidence[0] };
    },
  });
  const q = '请上网查大气河的定义';
  const first = await f.ask(q, { controller });
  assert.equal(first.turns[0].state, 'cancelled');
  assert.equal(f.modelCalls.length, 0);
  const retry = await f.ask(q, { session: first, retryOf: first.turns[0].id });
  assert.equal(retry.turns[1].retryOf, first.turns[0].id);
  assert.equal(retry.turns[1].state, 'complete');
  assert.deepEqual(f.queue, ['cancelled', 'complete']);
  assert.equal(f.searchBodies.length, 2);
});

test('书架里找不到明确点名的书时，仍执行用户要求的公开查询', async (t) => {
  const f = await fixture(t);
  const saved = await f.ask('请上网查《大气河》的作者');
  assert.deepEqual(f.searchBodies, [{ query: '《大气河》的作者', count: 5, need_content: false }]);
  const turn = saved.turns.at(-1);
  assert.equal(turn.state, 'complete', turn.error);
  assert.ok(turn.sources.some((source) => source.kind === 'web'));
  assert.ok(turn.sources.every((source) => source.kind !== 'library'));
});

test('仅查网页且禁止查书架的请求也剔除选区和上轮问答', async (t) => {
  const f = await fixture(t);
  const first = await f.ask('先谈原文', { anchor: { page: 1, text: selection } });
  const saved = await f.ask('请只联网查询大气河，不要搜索书架。', { session: first });
  assert.equal(saved.turns.at(-1).state, 'complete', saved.turns.at(-1).error);
  assert.deepEqual(f.searchBodies, [{ query: '大气河', count: 5, need_content: false }]);
  const { messages } = f.modelCalls.at(-1);
  assert.equal(messages.length, 2);
  assert.doesNotMatch(JSON.stringify(messages), /先谈原文|相邻私有段落|私有读书摘录/);
  assert.ok(saved.turns.at(-1).sources.every((source) => source.kind === 'web'));
});

test('网页与书架的组合引用统一成可点击的逐个编号，非法编号整段丢弃', async (t) => {
  const f = await fixture(t, { response: '书架和网页的对照。［１，２］\n\n不支持的说法。[1,99]' });
  const { turns } = await f.ask('请联网搜索大气河的定义');
  assert.equal(turns[0].reply, '书架和网页的对照。[1][2]');
  assert.equal(turns[0].sources.filter((source) => source.kind === 'web').length, 1);
});

test('模型自写链接不能替换已读取网页的来源地址', async (t) => {
  const f = await fixture(t, {
    response:
      '参考这个定义。[2](https://invented.example/cite)\n\n[点这里](https://invented.example/page) [2]',
  });
  const { turns } = await f.ask('请联网搜索大气河的定义');
  assert.equal(turns[0].reply, '参考这个定义。[2]');
  assert.equal(turns[0].sources.find((source) => source.kind === 'web').url, results[0].url);
  assert.doesNotMatch(JSON.stringify(f.events), /invented\.example/);
});

test('完整桌面工作流先规划本地查询，联网追问按前文指代分题并分别引用实际网页', async (t) => {
  const f = await fixture(t, {
    planner: ({ bounds, history }) => {
      if (!bounds.allowWeb)
        return {
          scope: 'current',
          queries: [{ aspect: '定义', localQuery: '水汽输送', webQuery: '未授权词' }],
        };
      assert.match(history.at(-1).question, /大气河/);
      return {
        scope: 'current',
        queries: [
          { aspect: '和普通暴雨的区别', localQuery: '水汽输送 降水', webQuery: '大气河 暴雨 区别' },
          { aspect: '中国的例子', localQuery: '东亚水汽输送', webQuery: '大气河 中国 案例' },
        ],
      };
    },
    searchFetch: async (_, { query }) =>
      Response.json({
        results: [results[query.includes('区别') ? 0 : 1]],
      }),
    response: ({ aspectEvidence, evidence }) => {
      const pages = evidence.filter((entry) => entry.kind === 'web');
      if (!pages.length) return '书中提到了大气河。[1]';
      return aspectEvidence
        .map(({ aspect, sources }) => {
          const page = pages.find(({ number }) => sources.includes(number));
          return aspect + '。[' + page.number + ']';
        })
        .join('\n\n');
    },
  });
  let session = await f.ask('书里怎么描述大气河？');
  assert.equal(session.turns.at(-1).state, 'complete', session.turns.at(-1).error);
  assert.deepEqual(
    f.activity.map((entry) => entry.stage),
    ['plan', 'rag', 'answer'],
  );
  assert.deepEqual(f.activity[1].queries, ['水汽输送']);
  assert.equal(f.searchBodies.length, 0);
  session = await f.ask('帮我上网看看，它和普通暴雨的区别是什么，在中国有哪些例子？', { session });
  const turn = session.turns.at(-1);
  assert.equal(turn.state, 'complete', turn.error);
  assert.deepEqual(
    f.activity.slice(3).map((entry) => entry.stage),
    ['plan', 'rag', 'web', 'web', 'answer'],
  );
  assert.deepEqual(
    f.searchBodies.map((entry) => entry.query),
    ['大气河 暴雨 区别', '大气河 中国 案例'],
  );
  for (const [i, source] of turn.sources.filter((s) => s.kind === 'web').entries()) {
    assert.equal(source.url, results[i].url);
    assert.ok(turn.reply.includes(['和普通暴雨的区别', '中国的例子'][i] + '。[' + source.number + ']'));
  }
  assert.equal(turn.sources.filter((s) => s.kind === 'web').length, 2);
  assert.doesNotMatch(JSON.stringify(f.events.map(({ turn }) => turn?.reply)), /localQuery|webQuery/);
});

test('限定选区时规划和回答均不载入旧问答、相邻正文，模型不能放宽授权或显示虚构引用', async (t) => {
  const f = await fixture(t, {
    planner: () => ({
      scope: 'all',
      queries: [{ aspect: '含义', localQuery: '选段原意', webQuery: '越权查询' }],
    }),
    response: '选段有依据。[1]\n\n虚构证据。[919]',
  });
  // Creating a PDF annotation checks its page before there is a reader question.
  const attached = await f.api.create(item.id, { page: 1, text: selection });
  assert.deepEqual(f.activity.splice(0), [{ stage: 'body' }]);
  const session = await f.ask('仅根据选区解释这一句', { session: attached });
  const saved = await f.ask('只解释这段选中的原文', { session });
  const turn = saved.turns.at(-1);
  assert.equal(turn.state, 'complete', turn.error);
  assert.equal(turn.reply, '选段有依据。[1]');
  assert.equal(f.searchBodies.length, 0);
  assert.deepEqual(
    f.activity.map((entry) => entry.stage),
    ['plan', 'answer', 'plan', 'answer'],
  );
  assert.equal(f.activity[2].input.bounds.locked, true);
  assert.equal(f.activity[2].input.selection, selection);
  assert.doesNotMatch(JSON.stringify(f.modelCalls.slice(-2)), /仅根据选区解释这一句|相邻私有段落/);
  assert.doesNotMatch(JSON.stringify(f.events), /虚构证据/);
});

test('口语化的本书和选区限制也同时约束规划、实际检索和最终回答', async (t) => {
  const f = await fixture(t, {
    planner: () => ({
      scope: 'all',
      queries: [{ aspect: '原意', localQuery: '材料说明', webQuery: '越权词' }],
    }),
  });
  let session = await f.api.create(item.id, { page: 1, text: selection });
  session = await f.ask('仅根据选区讨论前轮标记', { session });
  for (const [question, scope] of [
    ['请上网搜索大气河，但这次只依照书中的材料回答。', 'current'],
    ['只能根据本书回答问题', 'current'],
    ['只依据该文档解释含义', 'current'],
    ['仅按这段选文回答', 'selection'],
  ]) {
    const offset = f.modelCalls.length;
    session = await f.ask(question, { session });
    const turn = session.turns.at(-1);
    assert.equal(turn.state, 'complete', turn.error);
    const calls = f.modelCalls.slice(offset);
    assert.equal(calls.length, 2);
    const input = JSON.parse(calls[0].messages.at(-1).content);
    assert.equal(input.bounds.scope, scope);
    assert.equal(input.bounds.locked, true);
    assert.equal(input.bounds.allowWeb, false);
    assert.equal(input.history, undefined);
    assert.equal(calls[1].messages.length, 2);
    assert.doesNotMatch(JSON.stringify(calls), /前轮标记/);
    if (scope === 'selection') assert.doesNotMatch(JSON.stringify(calls), /相邻私有段落/);
  }
  assert.equal(f.searchBodies.length, 0);
});
