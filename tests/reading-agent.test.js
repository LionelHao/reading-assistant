import test from 'node:test';
import assert from 'node:assert/strict';
import { sourcesForTransfer } from '../src/main/web-citation.js';
import { agentAccess } from '../src/main/ai/graphs/agent-access.ts';
import { flushMetrics } from '../src/main/ai/observability/metrics.ts';
import { createDiscussions } from '../src/main/discussion.js';
import { prompt } from '../src/main/ai/prompts/index.ts';

const work = (i) => ({
  kind: 'project',
  title: '项目' + i,
  text: '设计摘要' + i,
  path: '10-Projects/项目' + i + '/说明.md',
  locator: 'L1-L3',
});
const list = ['list', { source: 'work' }];
const book = ['search', { source: 'shelf', query: '专业判断力' }];
const selected = '一个人擅长一个领域的标志就是这个人在这个领域有很好的品味';
function fixture(t, answers, options = {}) {
  const {
    anchor = selected,
    workOn = true,
    hit = Array.from({ length: 9 }, (_, i) => work(i + 1)),
  } = options;
  const env = process.env;
  process.env = {
    ...env,
    DEEPSEEK_API_KEY: 'offline-test',
    DEEPSEEK_BASE_URL: 'https://reading.invalid',
    READING_LANGSMITH_MODE: 'off',
  };
  t.after(() => {
    process.env = env;
  });
  const requests = [],
    events = [],
    actions = [],
    queued = [];
  let conversation = { id: 'session', document: 'doc', anchor: { text: anchor, page: null }, turns: [] };
  const privateData = {};
  const store = {
    read: async () => structuredClone(conversation),
    memory: async () => structuredClone(privateData),
    async update(id, mutate, memory) {
      const draft = structuredClone(conversation);
      await mutate(draft);
      if (memory) {
        privateData[memory.turnId] = structuredClone(memory.sources);
        if (memory.dependencies.length) {
          privateData.dependencies ??= {};
          privateData.dependencies[memory.turnId] = structuredClone(memory.dependencies);
        }
      }
      conversation = structuredClone(draft);
      return store.read();
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (options.traces && String(url) === 'https://api.smith.langchain.com/runs/batch') {
      options.traces.push(JSON.parse(Buffer.from(init.body).toString()).post);
      return new Response('{}');
    }
    assert.equal(String(url), 'https://reading.invalid/chat/completions');
    const request = JSON.parse(init.body);
    requests.push(request);
    const step = answers.shift();
    const reply = typeof step === 'function' ? step(request) : step;
    if (reply === undefined) throw new Error('意外的模型调用');
    const parts =
      typeof reply === 'string'
        ? [{ content: reply.slice(0, 2) }, { content: reply.slice(2) }]
        : [
            {
              tool_calls: reply.map(([name, args], index) => ({
                id: 'c' + requests.length + '_' + index,
                index,
                function: { name, arguments: JSON.stringify(args) },
              })),
            },
          ];
    return new Response(
      parts
        .map(
          (delta, i) =>
            'data: ' +
            JSON.stringify({
              choices: [
                {
                  delta,
                  finish_reason:
                    i === parts.length - 1 ? (typeof reply === 'string' ? 'stop' : 'tool_calls') : null,
                },
              ],
            }) +
            '\n\n',
        )
        .join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  const sources = { current: true, shelf: true, work: workOn, daily: false, inbox: false, viewpoints: false };
  const deps = {
    store,
    companionSettings: { read: async () => ({ defaultId: 'boyuan', sources: { ...sources } }) },
    library: {
      info: async () => ({ id: 'doc', title: '如何做出好产品', kind: 'web' }),
      list: async () => ({ items: [{ id: 'other', title: '行家', kind: 'pdf' }] }),
    },
    projects: {
      connected: () => true,
      search: async (...args) => {
        actions.push(['projects', ...args]);
        return { hits: hit, projectCount: hit.length, note: options.note };
      },
    },
    shelf: {
      search: async (q, opts) => {
        actions.push(['shelf', q, opts]);
        return Array.from({ length: 7 }, (_, i) => ({
          kind: 'library',
          document: 'other',
          title: '行家',
          text: '分辨差异' + i,
        }));
      },
    },
    sync: { enqueueDiscussion: (_, turn) => queued.push(structuredClone(turn)) },
    publicWeb: {
      enabled: async () => true,
      search: async (q) => {
        actions.push(['web', q]);
        return { sources: [] };
      },
    },
  };
  if (options.past) {
    const { past } = options;
    const read = store.read;
    store.all = async () => {
      actions.push(['past']);
      return [structuredClone(past), await read()];
    };
    store.read = async (id) => (id === past.id ? structuredClone(past) : read());
    store.wasRemoved = async (id) => id === past.id && Boolean(past.removed);
    store.memory = async (id) => (id === past.id ? {} : structuredClone(privateData));
    const info = deps.library.info;
    deps.library.info = async (id) => (id === 'other' ? { id, title: '行家', kind: 'pdf' } : info());
  }
  const host = createDiscussions(deps);
  const ask = async (text, speakers, send = () => {}) => {
    const session = await host.ask(
      'session',
      text,
      undefined,
      (update) => {
        events.push(structuredClone(update));
        send(update);
      },
      new AbortController().signal,
      speakers,
    );
    return session.turns.at(-1);
  };
  return { host, ask, requests, events, actions, queued, store, privateData, sources, deps };
}

test('060 单人直接思考、纠错和不确定性，无工具调用或事后审查', async (t) => {
  const f = fixture(t, ['对，1 加 1 等于 2。', '澳大利亚的首都是堪培拉。', '我无法确认这个署名。'], {
    anchor: '1＋1＝2',
  });
  for (const q of [
    '只看划线，这个题对吗？',
    '只看选区，悉尼是澳大利亚首都吗？',
    '只看这段，这句话是乔布斯说的吗？',
  ]) {
    const turn = await f.ask(q);
    assert.equal(turn.state, 'complete', turn.error);
    assert.equal(turn.modelRuns.length, 1);
  }
  assert.equal(f.requests.length, 3);
  assert.equal(f.actions.length, 0);
  assert.ok(
    f.events.some(
      (e) =>
        e.type === 'turn' &&
        e.turn.state === 'streaming' &&
        e.turn.reply.includes('对，') &&
        !e.turn.reply.includes('等于'),
    ),
  );
  assert.match(JSON.stringify(f.requests[2].messages), /堪培拉/);
  assert.match(prompt('agent.answer', { persona: '博远', rules: prompt('agent.rules') }), /自身知识/);
});

test('077 AC-3 只看跨页划线时两页选文共用一条引用，回到原文保留两段位置', async (t) => {
  const text = '左段\n右段';
  const pdfRanges = [
    { page: 3, start: 8, end: 10 },
    { page: 4, start: 0, end: 2 },
  ];
  const f = fixture(t, ['这句话从左段延续到右段。[1]']);
  await f.store.update('session', (session) => {
    session.anchor = { scope: 'selection', text, page: 3, pdfRanges };
  });
  f.deps.library.info = async () => ({ id: 'doc', title: '跨页样本', kind: 'pdf' });
  f.deps.library.text = async () => {
    f.actions.push(['read']);
    return { body: { pages: ['', '', 'LEFT_PAD左段', '右段RIGHT_PAD'] } };
  };

  const turn = await f.ask('只看划线，解释这句话。');
  assert.equal(turn.state, 'complete', turn.error);
  assert.deepEqual(f.actions, []);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0].tools, []);
  const input = JSON.parse(f.requests[0].messages[1].content);
  assert.equal(input.selection, text);
  assert.deepEqual(input.evidence, [{ text, number: 1 }]);
  assert.doesNotMatch(JSON.stringify(f.requests), /LEFT_PAD|RIGHT_PAD/);
  assert.deepEqual(turn.speeches[0].sourceNumbers, [1]);
  assert.equal(turn.sources.length, 1);
  const source = await f.host.resolveCitation('session', turn.id, turn.speeches[0].id, 1);
  assert.equal(source.document, 'doc');
  assert.equal(source.text, text);
  assert.equal(source.page, 3);
  assert.deepEqual(source.pdfRanges, pdfRanges);
});

test('060 项目选优只分析部分仍原样展示，另七份不传窗口和队列，重开可以继续问', async (t) => {
  const answer = '前两个项目都要先填表。[2] [3]';
  const f = fixture(t, [[list], answer, '剩下的项目里我会选第九个。']);
  const first = await f.ask('仔细理解一下这段话，再看我在知识库里做的项目，哪个可以提升产品力？');
  assert.equal(first.state, 'complete', first.error);
  assert.equal(f.actions[0][7], true);
  assert.equal(f.actions[0][6].work, true);
  assert.equal(f.requests.length, 2);
  assert.match(JSON.stringify(f.requests[1]), /设计摘要9/);
  assert.equal(first.speeches[0].text, answer);
  assert.deepEqual(
    first.sources.map((x) => x.number),
    [2, 3],
  );
  assert.doesNotMatch(JSON.stringify([f.events, f.queued]), /设计摘要9/);
  const reopened = createDiscussions(f.deps);
  await reopened.ask(
    'session',
    '只看划线，刚才另外七个呢？',
    undefined,
    () => {},
    new AbortController().signal,
  );
  assert.equal(f.actions.length, 1);
  assert.match(JSON.stringify(f.requests[2]), /设计摘要9/);
});

test('060 书架观点、无引文线索与不能定位的编号都不阻断交付', async (t) => {
  const f = fixture(t, [
    [book],
    '它谈分辨能力，和品味相通。[2] [88]',
    [book],
    '本次没有相似原文。凭记忆想到的书还需核实。',
  ]);
  const first = await f.ask('你查一下，还有其他的书籍有类似的这种观点吗？');
  assert.equal(first.state, 'complete', first.error);
  assert.match(first.reply, /\[88\]/);
  assert.equal(f.actions[0][0], 'shelf');
  assert.equal(await f.host.resolveCitation('session', first.id, first.speeches[0].id, 88), null);
  assert.equal(
    (await f.host.resolveCitation('session', first.id, first.speeches[0].id, 2)).document,
    'other',
  );
  assert.match((await f.ask('还有其他的书吗？')).reply, /凭记忆/);
  assert.equal(f.actions.length, 2);
});

test('089 旧偏好关闭也能直接查工作笔记，多轮补查及追问均不弹窗', async (t) => {
  const f = fixture(
    t,
    [
      [list],
      [['read', { ref: 'r1', query: '注册' }]],
      [['read', { ref: 'r2', query: '激活' }]],
      '优先改注册。',
      [list],
      '根据上次的资料继续。',
    ],
    { workOn: false },
  );
  const answer = await f.ask('看看我手头的项目该怎么改');
  assert.equal(answer.state, 'complete', answer.error);
  assert.equal(f.requests.length, 4);
  assert.deepEqual(
    f.actions.map((a) => a[2]),
    [undefined, '项目1', '项目2'],
  );
  assert.equal(f.requests[3].tools.length, 0);
  assert.equal(f.requests[3].messages.filter((m) => m.role === 'tool').length, 3);
  assert.equal(f.sources.work, false);
  assert.equal((await f.ask('再查一下项目')).state, 'complete');
  assert.equal(f.actions.length, 4);
  assert.match(JSON.stringify(f.requests[4].messages), /设计摘要9/);
  assert.ok(!f.events.some((e) => e.type === 'permission'));
  assert.doesNotMatch(f.requests[0].messages[0].content, /标为 confirm|先请求读者授权/);
  assert.equal(f.host.respondPermission, undefined);
});

test('089 停止查阅后不追加模型请求、保留取消终态且不入队两次', async (t) => {
  const f = fixture(t, [[list]], { workOn: false });
  f.deps.projects.search = async (q, p, o, signal) => {
    f.host.cancel('session');
    signal.throwIfAborted();
    throw new Error('取消未传给查阅工具');
  };
  const turn = await f.ask('看看知识库的全部项目');
  assert.equal(turn.state, 'cancelled', turn.error);
  assert.equal(f.requests.length, 1);
  assert.equal(f.actions.length, 0);
  assert.equal(f.queued.length, 1);
});

test('089 默认允许四类笔记，显式拒绝的来源不能被伪造调用恢复', async (t) => {
  const kinds = ['work', 'viewpoints', 'daily', 'inbox'];
  const hit = ['10-Projects/某项目', '20-Areas/观点', 'Daily', '00-Inbox'].map((prefix, i) => ({
    ...work(i),
    path: prefix + '/笔记.md',
    text: '原话-' + kinds[i],
  }));
  const calls = kinds.map((source) => ['search', { source, query: '笔记' }]);
  const f = fixture(t, [calls, '比较四份笔记。[2][3][4][5]', calls, '比较其余笔记。'], {
    workOn: false,
    hit,
  });
  Object.keys(f.sources).forEach((key) => {
    f.sources[key] = false;
  });
  const first = await f.ask('你认同吗？');
  assert.equal(first.state, 'complete', first.error);
  assert.equal(first.sources.length, 4);
  assert.deepEqual(sourcesForTransfer(first), []);
  assert.deepEqual(JSON.parse(f.requests[0].messages[1].content).sources, {
    current: true,
    shelf: true,
    work: true,
    viewpoints: true,
    daily: true,
    inbox: true,
  });
  assert.deepEqual(
    f.requests[1].messages
      .filter((m) => m.role === 'tool')
      .map((m) => JSON.parse(m.content).evidence.map((e) => e.text)),
    kinds.map((k) => ['原话-' + k]),
  );
  await f.ask('这次别查日记');
  assert.equal(f.actions.length, 7);
  const tools = f.requests[2].tools.find((t) => t.function.name === 'search');
  assert.ok(!tools.function.parameters.properties.source.enum.includes('daily'));
  assert.equal(
    JSON.parse(f.requests[3].messages.filter((m) => m.role === 'tool')[2].content).status,
    'denied',
  );
  assert.equal(
    f.events.some((e) => e.type === 'permission'),
    false,
  );
});

const pastSession = () => ({
  id: 'different-session',
  document: 'other',
  createdAt: '2024-04-03T10:00:00.000Z',
  anchor: { text: '读书', page: 1 },
  turns: [
    {
      id: 'past-round',
      question: '为什么关掉读书榜？',
      reply: '我给作家寄了一封蓝色的信。',
      state: 'complete',
      sources: [],
    },
  ],
});
const findPast = ['search', { source: 'discussions', query: '读书榜' }];
test('089 模型自主跨书回看，旧话只在本机保存，同场可用，删除后阻断派生回答和引用', async (t) => {
  const past = pastSession();
  const f = fixture(
    t,
    [[findPast], '关榜后的经历很特别。[2]', '我还记得你提过那段经历。', '没有可以核对的原话。'],
    { past },
  );
  const first = await f.ask('我会不会太在意读者数量？', { ids: ['wenchuan'], mode: 'independent' });
  assert.equal(first.state, 'complete', first.error);
  assert.deepEqual(f.actions, [['past']]);
  assert.doesNotMatch(JSON.stringify(f.requests[0]), /蓝色的信/);
  assert.match(f.requests[0].messages[0].content, /discussions/);
  const material = f.requests[1].messages.at(-1).content;
  assert.match(material, /蓝色的信/);
  assert.match(material, /行家.*2024-04-03.*第 1 轮/);
  assert.doesNotMatch(material, /different-session|local-discussion|past-round/);
  assert.doesNotMatch(JSON.stringify([f.queued, f.events]), /蓝色的信/);
  assert.deepEqual(sourcesForTransfer(first), []);
  assert.equal(first.requiresLocalReview, true);
  const open = () => f.host.resolveCitation('session', first.id, first.speeches[0].id, 2);
  assert.match((await open()).text, /蓝色的信/);
  const derived = await f.ask('只看划线，刚才怎么说的？');
  assert.equal(derived.requiresLocalReview, true);
  assert.match(JSON.stringify(f.requests[2].messages), /蓝色的信/);
  assert.equal(f.actions.length, 1);
  past.removed = true;
  await f.ask('后来呢？');
  assert.doesNotMatch(JSON.stringify(f.requests[3].messages), /蓝色的信|关榜后的经历|那段经历/);
  assert.equal(await open(), null);
});

test('089 明确排除的书也不能从旧讨论转述，只查讨论时仍可跨书接续', async (t) => {
  const past = pastSession();
  past.turns[0].sources = [{ kind: 'library', document: 'doc', number: 1, text: past.anchor.text }];
  const f = fixture(t, [[findPast], '没有旧话。', [findPast], '没有记录。', [findPast], '我记得。'], {
    past,
  });
  await f.ask('别查其他书');
  await f.ask('不要查这本书');
  assert.doesNotMatch(JSON.stringify(f.requests), /蓝色的信/);
  await f.ask('只查过往讨论');
  assert.match(f.requests.at(-1).messages.at(-1).content, /蓝色的信/);
  assert.equal(agentAccess('再说说', [{ question: '后面都别查其他书' }]).pastBook('shelf'), false);
});

test('089 普通讨论由模型选择，明确限制前置生效，指令中的引文不授权也不缩小范围', async (t) => {
  const f = fixture(t, ['直接回答。', [findPast, book, list], '只查书。', [findPast, list], '只查项目。'], {
    past: pastSession(),
  });
  await f.ask('你记得以前的讨论吗？');
  assert.equal(f.actions.length, 0);
  await f.ask('别查知识库');
  assert.deepEqual(
    f.actions.map((a) => a[0]),
    ['shelf'],
  );
  await f.ask('别翻以前的讨论，看看项目。');
  assert.deepEqual(
    f.actions.map((a) => a[0]),
    ['shelf', 'projects'],
  );
  for (const phrase of [
    '别翻以前的讨论',
    '只看划线',
    '只看这本书',
    '这次别查了',
    '不要回看旧讨论',
    '只查日记',
  ]) {
    assert.equal(agentAccess(phrase, []).local('discussions'), false, phrase);
  }
  for (const phrase of ['别查日记和收件箱', '不要读取日记、收件箱', '不要查我的日记或者我的收件箱']) {
    const access = agentAccess(phrase, []);
    assert.equal(access.local('daily'), false, phrase);
    assert.equal(access.local('inbox'), false, phrase);
    assert.equal(access.local('work'), true, phrase);
  }
  assert.equal(agentAccess('他写了“别翻以前的讨论”', []).local('discussions'), true);
  assert.equal(agentAccess('后来呢？', [{ question: '接下来都别翻以前的讨论' }]).local('discussions'), false);
  assert.equal(agentAccess('后来呢？', [{ question: '这次别翻以前的讨论' }]).local('discussions'), true);
});

test('060 模型独立追查、共享检索预算并隔离首答，后取来源不能补上早先错号', async (t) => {
  const f = fixture(t, [
    [book],
    [list],
    'READY',
    '第一个独立意见 [18]',
    '另一份独立意见',
    [['search', { source: 'current', query: '新证据' }]],
    '我现在回应 [18]',
    '我仍有分歧',
  ]);
  const search = f.deps.shelf.search;
  f.deps.shelf.search = async (q, opts) => {
    if (opts.only) {
      f.actions.push(['current', q]);
      return [{ kind: 'library', title: '如何做出好产品', document: 'doc', text: '新证据' }];
    }
    return search(q, opts);
  };
  const turn = await f.ask('对比一下这些项目', { ids: ['boyuan', 'zhixing'], mode: 'exchange' });
  assert.equal(turn.state, 'complete', turn.error);
  assert.deepEqual(
    turn.speeches.map((s) => s.phase),
    ['first', 'first', 'response', 'response'],
  );
  assert.equal(f.actions.length, 3);
  assert.equal(f.requests.length, 8);
  assert.doesNotMatch(JSON.stringify(f.requests[4]), /第一个独立意见/);
  assert.match(JSON.stringify(f.requests[5]), /第一个独立意见/);
  assert.match(JSON.stringify(f.requests[5]), /另一份独立意见/);
  for (const req of f.requests.slice(-2)) {
    assert.equal(req.tools.length, 0);
    assert.match(JSON.stringify(req), /新证据/);
  }
  assert.equal(await f.host.resolveCitation('session', turn.id, turn.speeches[0].id, 18), null);
  assert.equal((await f.host.resolveCitation('session', turn.id, turn.speeches[2].id, 18)).text, '新证据');
});

test('060 只看划线和只看本书的生命周期、禁止来源与不授予联网', async (t) => {
  const f = fixture(t, [
    '能直接判断。',
    [book, list],
    '只翻了书。',
    [book, list],
    '仅本书。',
    '不查。',
    '你希望继续自己推还是翻书？',
  ]);
  await f.ask('只看划线，先自己推。');
  assert.deepEqual(f.requests[0].tools, []);
  await f.ask('别查知识库，看看其他书。');
  assert.deepEqual(
    f.actions.map((x) => x[0]),
    ['shelf'],
  );
  await f.ask('接下来都只看这本书。');
  await f.ask('那还有例子吗？');
  assert.equal(f.actions.length, 1);
  assert.deepEqual(JSON.parse(f.requests.at(-1).messages[1].content).sources, { current: true });
  const turn = await f.ask('解除限制。咱们先自己推，另一个怎么办？');
  assert.match(turn.reply, /你希望/);
  assert.equal(JSON.parse(f.requests.at(-1).messages[1].content).sources.work, true);
  for (const req of f.requests)
    assert.equal(
      req.tools.some((x) => x.function.name === 'webSearch'),
      false,
    );
});

test('060 明确要求查证可查书，无材料时给判断标准，故障与旧副本信息交给模型', async (t) => {
  const f = fixture(
    t,
    [
      [book],
      '这只是转述。',
      [list],
      '新版下载失败，按上次同步分析。',
      [list],
      '可以先看新用户完成第一件事前需要做几个决定。',
    ],
    { note: '某设计文档有更新。使用 2026-12-14 20:00 同步的旧版。' },
  );
  await f.ask('这真是乔布斯说的吗？');
  assert.equal(f.actions[0][0], 'shelf');
  const old = await f.ask('我的项目该怎么改？');
  assert.equal(old.state, 'complete', old.error);
  assert.match(f.requests.at(-1).messages.at(-1).content, /2026-12-14 20:00/);
  f.deps.projects.search = async () => {
    throw new Error('private error');
  };
  const failed = await f.ask('再对比一下？');
  assert.equal(failed.state, 'complete', failed.error);
  assert.match(f.requests.at(-1).messages.at(-1).content, /unavailable/);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /private error/);
});

test('060 授权撤销后排除衍生对话与未显示资料，历史点击不再放行', async (t) => {
  const f = fixture(t, [[list], '这是我的旧建议 [2]', '这次没有那些资料。']);
  const first = await f.ask('从知识库找项目。');
  f.deps.projects.connected = () => false;
  await f.ask('只看划线，比较旧建议。');
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /设计摘要|我的旧建议/);
  assert.equal(await f.host.resolveCitation('session', first.id, first.speeches[0].id, 2), null);
});

test('060 超限历史仅压缩一次，近期两轮原话及更正可用，读历史不重新查库', async (t) => {
  const f = fixture(t, ['第 2 轮读者从 8 更正为 3 项。', [['recall', { round: 2 }]], '3 项。']);
  await f.store.update('session', (s) => {
    for (let i = 1; i <= 14; i++)
      s.turns.push({
        id: String(i),
        question: i === 2 ? '数错了，其实只有3项必填' : '第' + i + '轮的问题',
        reply: '我的分析'.repeat(580),
        sources: [],
        state: 'complete',
      });
  });
  const turn = await f.ask('只看划线和本场历史，有多少项必填？');
  assert.equal(turn.state, 'complete', turn.error);
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests[0].messages[0].content, prompt('agent.compress'));
  assert.equal(f.requests[1].messages[1].content, f.requests[2].messages[1].content);
  assert.match(f.requests[1].messages[1].content, /8 更正为 3/);
  assert.match(f.requests[1].messages[1].content, /第13轮的问题/);
  assert.match(f.requests.at(-1).messages.at(-1).content, /数错了/);
  assert.equal(f.actions.length, 0);
});

test('060 停止保留首段，手动重试另建轮次，重复终态不入队', async (t) => {
  const f = fixture(t, ['对，你可以继续。', '重试已完成。']);
  const partial = await f.ask('怎么办？', undefined, (event) => {
    if (event.turn?.state === 'streaming' && event.turn.reply) f.host.cancel('session');
  });
  assert.equal(partial.state, 'cancelled');
  assert.equal(partial.speeches[0].text, '对，');
  assert.equal(f.queued.length, 1);
  const session = await f.host.ask(
    'session',
    partial.question,
    partial.id,
    () => {},
    new AbortController().signal,
    { retrySpeech: partial.speeches[0].id },
  );
  assert.equal(session.turns[1].retryOf, partial.id);
  assert.equal(session.turns[1].state, 'complete');
  assert.equal(f.queued.length, 2);
});

test('060 只准许本次要求的联网，跨检索轮次去重且不超过三个公开词', async (t) => {
  const web = (query) => ['webSearch', { query }];
  const f = fixture(t, [
    [web('大气河定义'), web('大气河定义'), web('大气河形成')],
    [web('大气河长度'), web('大气河颜色')],
    '这次未取得相关网页。',
  ]);
  const answer = await f.ask('请联网搜索大气河的定义与形成过程');
  assert.equal(answer.state, 'complete', answer.error);
  assert.deepEqual(
    f.actions.map((a) => a[1]),
    ['大气河定义', '大气河形成', '大气河长度'],
  );
  assert.equal(f.requests.length, 3);
  assert.ok(!f.requests.at(-1).tools.some((s) => s.function.name === 'webSearch'));
  assert.equal(f.requests.at(-1).messages.filter((m) => m.role === 'tool').length, 5);
});

test('060 没有引用也可回答，接受联网建议后只执行用户改过的词，不重问规划器', async (t) => {
  const f = fixture(t, [
    '我印象中有这样的观点，尚未核实。\n【建议】{"kind":"web","query":"专业能力研究","reason":"需要核实公开资料"}',
    '没有找到原文。',
  ]);
  const proposal = await f.ask('这种说法有依据吗？');
  assert.equal(f.actions.length, 0);
  assert.equal(proposal.suggestion.kind, 'web');
  assert.doesNotMatch(proposal.reply, /【建议】/);
  const session = await f.host.ask('session', '', undefined, () => {}, new AbortController().signal, {
    accept: proposal.id,
    query: '专业能力 相关研究',
  });
  assert.equal(session.turns.at(-1).state, 'complete', session.turns.at(-1).error);
  assert.deepEqual(f.actions, [['web', '专业能力 相关研究']]);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests.at(-1).tools.length, 0);
  assert.doesNotMatch(JSON.stringify(f.queued), /【建议】/);
});

test('060 目录包含全部项目，未预览的第 27 个也能精读，伪造标识不能打开文件', async (t) => {
  const f = fixture(t, [
    [list],
    [
      ['read', { query: '注册', ref: 'r27' }],
      ['read', { query: '注册', ref: '../../bad' }],
    ],
    '我重点看了第 27 项。',
  ]);
  const projects = Array.from({ length: 27 }, (_, i) => '项目' + (i + 1));
  const read = [];
  f.deps.projects.search = async (_q, project) => {
    if (project) {
      read.push(project);
      return { hits: [work(27)] };
    }
    return { hits: projects.slice(0, 24).map((_, i) => work(i + 1)), projectCount: 27, projectIds: projects };
  };
  const turn = await f.ask('比较我做的项目');
  assert.equal(turn.state, 'complete', turn.error);
  assert.deepEqual(read, ['项目27']);
  assert.equal(JSON.parse(f.requests[1].messages.at(-1).content).projects.length, 27);
  assert.match(JSON.stringify(f.requests[2].messages), /设计摘要27/);
});

const revision = 'a'.repeat(40);
const folder = '30-Knowledge/审读备忘';
const notes = ['甲篇', '乙篇'].map((name) => ({
  path: folder + '/' + name + '.md',
  title: '谈品味',
  summary: name + '的鉴别方法',
}));
const noteHit = (path) => ({
  kind: 'project',
  path,
  title: '谈品味',
  locator: 'L7-L8',
  url: 'https://github.com/demo/notebook/blob/' + revision + '/' + encodeURI(path) + '#L7-L8',
  text: path === notes[1].path ? '行家盲评时分辨细节。' : '另一篇同名原文。',
});
const vaultList = (args = {}) => ['list', { source: 'vault', ...args }];
const readNote = (ref) => ['read', { ref, query: '分辨细节' }];
const resultOf = (request) => JSON.parse(request.messages.at(-1).content);
const listScope = (request) =>
  request.tools.find(({ function: fn }) => fn.name === 'list').function.parameters.properties.source.enum;
const listNotes = (request) => [vaultList({ ref: resultOf(request).folders[0].ref })];
const readSecond = (request) => [readNote(resultOf(request).documents[1].ref)];

function notesFixture(t, answers, options) {
  const f = fixture(t, answers, options);
  f.deps.projects.browseNotes = async (request, sources, signal) => {
    signal.throwIfAborted();
    f.actions.push([request, sources]);
    if (request.op === 'folders') return { revision, total: 1, folders: [{ folder, count: 2 }] };
    if (request.op === 'documents' || request.op === 'names') return { revision, total: 2, documents: notes };
    return { revision, hits: [noteHit(request.path)] };
  };
  return f;
}

test('099 只列指定的资料类别，目录操作与查阅沿用同一范围', () => {
  const keys = ['current', 'shelf', 'work', 'daily', 'inbox', 'viewpoints', 'discussions'];
  for (const [question, expected] of [
    ['只列书架上的书', ['shelf']],
    ['只列出书架和日记', ['shelf', 'daily']],
    ['只浏览这本书的章节', ['current']],
    ['只列当前文档的目录', ['current']],
    ['只列出个人知识库里的日记', ['daily']],
    ['只查知识库里的日记和收件箱', ['daily', 'inbox']],
    ['只列个人观点', ['viewpoints']],
    ['只列项目', ['work']],
    ['只看我的知识笔记', ['work']],
    ['只列随手记', ['inbox']],
    ['别列日记目录和收件箱清单', ['current', 'shelf', 'work', 'viewpoints', 'discussions']],
    ['别查资料库，查书架', ['current', 'shelf']],
    ['只看划线，不要列目录', []],
  ]) {
    const access = agentAccess(question, []);
    assert.deepEqual(
      keys.filter((k) => access.local(k)),
      expected,
      question,
    );
  }
});

test('099 三轮列目录、选同名笔记并定向取证，目录不占编号或进入远程追踪', async (t) => {
  const traces = [];
  const f = notesFixture(t, [[vaultList()], listNotes, readSecond, '行家用盲评来检验。[2]'], { traces });
  process.env.READING_LANGSMITH_MODE = 'full';
  process.env.LANGSMITH_API_KEY = 'offline-trace-test';
  const turn = await f.ask('别查日记，看看我整理的笔记里有什么例子。');
  await flushMetrics();
  assert.equal(turn.state, 'complete', turn.error);
  assert.equal(f.requests.length, 4);
  assert.ok(listScope(f.requests[0]).includes('vault'));
  assert.ok(f.requests[0].messages[0].content.includes(prompt('agent.rules')));
  assert.deepEqual(f.requests[3].tools, []);
  const allowed = { current: false, shelf: false, work: true, daily: false, inbox: true, viewpoints: true };
  assert.deepEqual(f.actions, [
    [{ op: 'folders', query: '', offset: 0 }, allowed],
    [{ op: 'documents', folder, revision, query: '', offset: 0 }, allowed],
    [{ op: 'read', path: notes[1].path, revision, query: '分辨细节' }, allowed],
  ]);
  const { folders, total } = resultOf(f.requests[1]);
  assert.equal(total, 1);
  assert.equal(folders[0].source, 'work');
  assert.equal(folders[0].count, 2);
  assert.match(folders[0].name, /审读备忘/);
  const { documents } = resultOf(f.requests[2]);
  assert.notEqual(documents[0].ref, documents[1].ref);
  assert.deepEqual(
    documents.map(({ ref, ...meta }) => meta),
    notes.map(({ title, summary }) => ({ title, summary })),
  );
  const hit = noteHit(notes[1].path);
  const { kind, title, locator, text } = hit;
  assert.deepEqual(resultOf(f.requests[3]).evidence, [
    { number: 2, kind, title, text, locator, ref: documents[1].ref },
  ]);
  const citation = await f.host.resolveCitation('session', turn.id, turn.speeches[0].id, 2);
  assert.equal(citation.path, hit.path);
  assert.equal(citation.url, hit.url);
  assert.equal(citation.locator, locator);
  assert.deepEqual(sourcesForTransfer(turn), []);
  assert.doesNotMatch(JSON.stringify(f.requests[0]), /审读备忘|鉴别方法/);
  assert.doesNotMatch(JSON.stringify(f.requests), /甲篇\.md|乙篇\.md|a{40}|github\.com|另一篇同名原文/);
  assert.doesNotMatch(JSON.stringify(f.requests.slice(0, 3)), /行家盲评/);
  assert.match(JSON.stringify(traces), /我整理的笔记/);
  assert.doesNotMatch(JSON.stringify(traces), /审读备忘|鉴别方法|行家盲评/);
  assert.doesNotMatch(JSON.stringify([f.queued, f.events]), /鉴别方法/);
});

test('099 只列目录不能继续取文档，不读正文时不提供简介、原文或读取工具', async (t) => {
  const f = notesFixture(t, [
    [vaultList()],
    listNotes,
    '只列出了目录。',
    [vaultList()],
    listNotes,
    [list, book, readNote('r1')],
    '只列出了名称。',
  ]);
  const first = await f.ask('只列知识库目录，不要读取任何正文。');
  assert.equal(first.state, 'complete');
  const listTool = f.requests[0].tools.find((tool) => tool.function.name === 'list');
  assert.equal(listTool.function.parameters.properties.ref, undefined);
  assert.equal(resultOf(f.requests[2]).status, 'denied');
  const second = await f.ask('请列知识库的文件名，不要读正文。');
  assert.equal(second.state, 'complete');
  assert.deepEqual(resultOf(f.requests[5]).documents, [{ title: '甲篇' }, { title: '乙篇' }]);
  assert.deepEqual(
    f.actions.map(([request]) => request.op),
    ['folders', 'folders', 'names'],
  );
  for (const request of f.requests) {
    assert.ok(!request.tools.some((tool) => ['search', 'read'].includes(tool.function.name)));
    assert.doesNotMatch(JSON.stringify(request), /鉴别方法|行家盲评/);
  }
});

test('099 同轮允许联网也不外发知识库目录名、文档标题、简介或临时引用', async (t) => {
  const web = (query) => ['webSearch', { query }];
  const f = notesFixture(t, [
    [vaultList()],
    listNotes,
    (request) => [
      web('审读备忘 工程管理'),
      web('谈品味 工程管理'),
      web('乙篇的鉴别方法'),
      web(resultOf(request).documents[0].ref + ' 工程管理'),
      web('工程管理方法'),
    ],
    '只核对公开的工程管理方法。',
  ]);
  const turn = await f.ask('先看知识库的目录，再联网查下公开的工程管理方法');
  assert.equal(turn.state, 'complete', turn.error);
  assert.deepEqual(
    f.actions.filter(([name]) => name === 'web'),
    [['web', '工程管理方法']],
  );
});

test('099 目录与文档引用不可混用、伪造或跨次复用，即使再次列出同一文档', async (t) => {
  let oldFolder, oldDocument;
  const f = notesFixture(t, [
    [vaultList()],
    (req) => {
      oldFolder = resultOf(req).folders[0].ref;
      return [vaultList({ ref: oldFolder })];
    },
    (req) => {
      oldDocument = resultOf(req).documents[1].ref;
      return [
        readNote(oldFolder),
        vaultList({ ref: oldDocument }),
        readNote('r999'),
        vaultList({ path: 'x' }),
      ];
    },
    '没有可核对的原文。',
    [vaultList()],
    listNotes,
    (req) => [vaultList({ ref: oldFolder }), readNote(oldDocument), ...readSecond(req)],
    '这次取得原文。[2]',
  ]);
  assert.equal((await f.ask('列目录再找笔记。')).state, 'complete');
  const again = await f.ask('重新查阅同一份材料。');
  assert.equal(again.state, 'complete', again.error);
  const statuses = (i) =>
    f.requests[i].messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content).status);
  assert.deepEqual(statuses(3), ['ok', 'ok', 'invalid', 'invalid', 'invalid', 'invalid']);
  assert.deepEqual(statuses(7), ['ok', 'ok', 'invalid', 'invalid', 'ok']);
  assert.deepEqual(
    f.actions.map(([r]) => r.op),
    ['folders', 'documents', 'folders', 'documents', 'read'],
  );
  assert.equal(again.sources[0].text, noteHit(notes[1].path).text);
});

test('099 目录查询支持筛选和偏移，空结果与不可用分开，禁止回退至全库搜索', async (t) => {
  const args = { query: '品味', offset: 2 };
  const f = notesFixture(t, [
    [vaultList(args)],
    (req) => [vaultList({ ...args, ref: resultOf(req).folders[0].ref })],
    '这一页没有候选。',
    [vaultList()],
    '目前无法核对。',
  ]);
  f.deps.projects.browseNotes = async (request) => {
    f.actions.push(request);
    if (!request.query) throw new Error('不公开的索引异常');
    return request.op === 'folders'
      ? { revision, total: 3, folders: [{ folder, count: 2 }] }
      : { revision, total: 2, documents: [] };
  };
  await f.ask('看看知识库里有没有品味这个主题的资料。');
  assert.deepEqual(f.actions, [
    { op: 'folders', ...args },
    { op: 'documents', folder, revision, ...args },
  ]);
  assert.equal(resultOf(f.requests[1]).total, 3);
  assert.equal(resultOf(f.requests[2]).status, 'empty');
  await f.ask('再找一次。');
  assert.equal(resultOf(f.requests[4]).status, 'unavailable');
  assert.equal(f.actions.length, 3);
  assert.doesNotMatch(JSON.stringify(f.requests), /不公开的索引异常/);
});

test('099 翻过最后一页仍按目录总数登记依赖，撤权不沿用统计结果', async (t) => {
  const f = notesFixture(t, [[vaultList({ offset: 30 })], '此前查到十一个目录。', '不再沿用。']);
  f.deps.projects.browseNotes = async () => ({ revision, total: 11, folders: [] });
  const turn = await f.ask('只列日记目录。');
  assert.equal(turn.requiresLocalReview, true);
  assert.deepEqual(resultOf(f.requests[1]), { status: 'empty', total: 11, folders: [] });
  f.deps.projects.connected = () => false;
  await f.ask('刚才有多少个？');
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages), /十一个目录/);
});

test('099 查阅前落实单类范围，拒绝时不列目录，撤权后剔除只见过目录的派生回答', async (t) => {
  const f = notesFixture(t, [
    '与资料无关的推理。',
    [vaultList()],
    '未查阅。',
    [vaultList()],
    '目录中的日期线索。',
    '仅接续推理。',
  ]);
  f.deps.projects.browseNotes = async (request, sources) => {
    f.actions.push(sources);
    return { revision, total: 1, folders: [{ folder: 'Daily', count: 1 }] };
  };
  await f.ask('只看划线，你怎么看？');
  await f.ask('别列个人资料库。');
  assert.deepEqual(f.actions, []);
  assert.ok(!listScope(f.requests[1]).includes('vault'));
  const result = await f.ask('只列出日记');
  assert.equal(result.state, 'complete', result.error);
  assert.deepEqual(listScope(f.requests[3]), ['vault']);
  assert.deepEqual(f.actions, [
    { current: false, shelf: false, work: false, daily: true, viewpoints: false, inbox: false },
  ]);
  assert.equal(resultOf(f.requests[4]).folders[0].source, 'daily');
  assert.equal(result.requiresLocalReview, true);
  assert.deepEqual(result.sources, []);
  f.deps.projects.connected = () => false;
  await f.ask('接着说。');
  const history = JSON.stringify(f.requests[5].messages);
  assert.match(history, /与资料无关的推理/);
  assert.doesNotMatch(history, /目录中的日期线索/);
});

for (const [problem, op, status, data] of [
  ['日记', 'folders', 'denied', { total: 1, folders: [{ folder: 'Daily/私密日记', count: 10 }] }],
  [
    '旧讨论',
    'folders',
    'denied',
    { total: 1, folders: [{ folder: '20-Areas/阅读/书籍/某书/讨论/私密对话', count: 9 }] },
  ],
  [
    '跨目录文件',
    'documents',
    'denied',
    { total: 1, documents: [{ path: 'Daily/私密日记.md', title: '未获准标题', summary: '未获准简介' }] },
  ],
  ['异版原文', 'read', 'unavailable', { revision: 'b'.repeat(40), hits: [noteHit(notes[1].path)] }],
  [
    '无效行号',
    'read',
    'unavailable',
    {
      hits: [
        {
          ...noteHit(notes[1].path),
          locator: 'L9-L2',
          url: noteHit(notes[1].path).url.replace('L7-L8', 'L9-L2'),
        },
      ],
    },
  ],
  ['同名文件原文', 'read', 'unavailable', { hits: [noteHit(notes[0].path)] }],
]) {
  test('099 索引误返' + problem + '时不把材料交给模型', async (t) => {
    const calls = [[vaultList()], listNotes, readSecond].slice(
      0,
      ['folders', 'documents', 'read'].indexOf(op) + 1,
    );
    const f = notesFixture(t, [...calls, '未能核对。']);
    const browse = f.deps.projects.browseNotes;
    f.deps.projects.browseNotes = async (request, sources, signal) =>
      request.op === op ? { revision, ...data } : browse(request, sources, signal);
    const turn = await f.ask('别查日记和讨论，查一下笔记。');
    assert.equal(turn.state, 'complete', turn.error);
    assert.deepEqual(turn.sources, []);
    assert.equal(resultOf(f.requests.at(-1)).status, status);
    assert.doesNotMatch(
      JSON.stringify(f.requests),
      /私密日记|私密对话|未获准标题|未获准简介|行家盲评|另一篇同名原文/,
    );
  });
}

test('099 停止列目录时取消索引请求，不再向模型发送候选', async (t) => {
  const f = notesFixture(t, [[vaultList()]]);
  f.deps.projects.browseNotes = async (request, sources, signal) => {
    f.host.cancel('session');
    signal.throwIfAborted();
    throw new Error('取消未传给目录查阅');
  };
  assert.equal((await f.ask('查找个人资料。')).state, 'cancelled');
  assert.equal(f.requests.length, 1);
  assert.equal(f.queued.length, 1);
});

test('060 限定划线时回读历史，点击对应新号可回到旧版，没有重新打开资料', async (t) => {
  const f = fixture(t, [[list], '我看到了这些项目。', [['recall', { round: 1 }]], '我会优先改第九个。[10]']);
  await f.ask('看看我手头有哪些项目。');
  const next = await f.ask('只看划线，我们第一轮聊的最后一个项目呢？');
  assert.equal(f.actions.length, 1);
  assert.deepEqual(
    f.requests[2].tools.map((s) => s.function.name),
    ['recall'],
  );
  assert.equal((await f.host.resolveCitation('session', next.id, next.speeches[0].id, 10)).text, '设计摘要9');
});

test('060 发言自然段和畸形引用不被控制行误删，不因归档多花一次调用', async (t) => {
  const f = fixture(t, ['第一段\n【建议】可以先观察。', '两个说法 [99]。', '第三个判断。']);
  const app = createDiscussions({
    ...f.deps,
    suggestArchive: async () => {
      throw new Error('不应调用归档判断');
    },
  });
  for (const q of ['先聊聊', '能否复述', '然后呢'])
    await app.ask('session', q, undefined, () => {}, new AbortController().signal);
  const session = await f.store.read();
  assert.match(session.turns[0].reply, /先观察/);
  assert.match(JSON.stringify(f.requests[2].messages), /两个说法/);
  assert.equal(f.requests.length, 3);
  assert.equal(session.proposal?.through, session.turns[2].id);
});

test('060 草稿中的划线原句保留本场历史，任意工具建议不能带入邻文，否定限制仍可查阅', async (t) => {
  const f = fixture(
    t,
    ['HISTORY_X', [['search', { source: 'current', query: '主持人' }]], '按前文解释。', '能进一步阅读。'],
    { anchor: '每周轮换主持人。' },
  );
  let bodyReads = 0;
  f.deps.library.text = async () => {
    bodyReads++;
    return { body: { pages: ['每周轮换主持人。NEIGHBOR_X'] } };
  };
  await f.ask('之前的约定是什么？');
  const turn = await f.ask('只需要看划线部分，按刚才的意思解释。');
  assert.equal(turn.state, 'complete', turn.error);
  for (const req of f.requests.slice(1)) {
    assert.deepEqual(
      req.tools.map((x) => x.function.name),
      ['recall'],
    );
    assert.match(JSON.stringify(req), /HISTORY_X/);
    assert.doesNotMatch(JSON.stringify(req), /NEIGHBOR_X/);
  }
  assert.match(f.requests[2].messages.at(-1).content, /denied/);
  assert.equal(f.actions.length, 0);
  assert.equal(bodyReads, 0);
  await f.ask('不要只看划线，看看书架。');
  assert.equal(JSON.parse(f.requests.at(-1).messages[1].content).sources.shelf, true);
});

test('060 取到 9 个项目仅评 3 个，没有选第一名也不删改或补答', async (t) => {
  const reply = '项目一的表单分了三页 [2]。项目二的按钮不容易找到 [3]。项目三的初次使用路径需要确认 [4]。';
  const f = fixture(t, [[list], reply]);
  const turn = await f.ask('九个项目中最值得先优化的是哪个？');
  assert.equal(turn.speeches[0].text, reply);
  assert.equal(turn.state, 'complete');
  assert.equal(f.requests.length, 2);
  assert.equal(JSON.parse(f.requests[1].messages.at(-1).content).evidence.length, 9);
});

test('060 直接观点、行家眼力和厨师类比可同时保留，七条无关命中可给未核实线索', async (t) => {
  const reply =
    '设计师一段直接谈审美 [2]。能分辨微小差别还不等于能判断好坏 [3]。把学会品尝类比为训练判断力，是我的理解 [4]。';
  const fallback = '这次没有找到相近原文。我记得一本谈手艺的书，书名和原话还需要核实。';
  const f = fixture(t, [[book], reply, [book], fallback]);
  let attempts = 0;
  f.deps.shelf.search = async () => {
    const texts =
      attempts++ === 0
        ? ['好设计师有审美品味。', '行家能分辨细微差别。', '好厨师要先学会吃。']
        : Array.from({ length: 7 }, (_, i) => '咖啡品味节的第' + (i + 1) + '号展位。');
    return texts.map((text, page) => ({
      kind: 'library',
      document: 'other',
      title: '虚构访谈',
      text,
      page: page + 1,
    }));
  };
  const direct = await f.ask('其他书里有类似观点吗？');
  assert.equal(direct.speeches[0].text, reply);
  assert.deepEqual(
    direct.sources.map((s) => s.page),
    [1, 2, 3],
  );
  const second = await f.ask('其他篇章还有吗？');
  assert.equal(JSON.parse(f.requests[3].messages.at(-1).content).evidence.length, 7);
  assert.equal(second.speeches[0].text, fallback);
  assert.deepEqual(second.sources, []);
  assert.equal(attempts, 2);
  assert.equal(f.actions.length, 0);
});

test('102 AC-1 分片工具协议不落盘，保留其前后正文与普通比较符号', async (t) => {
  const xml =
    '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="read">秘密参数</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
  const f = fixture(t, [xml + '甲 < 乙。', xml]);
  const turn = await f.ask('只看划线。');
  assert.equal(turn.speeches[0].text, '甲 < 乙。');
  assert.equal((await f.ask('只看划线。')).state, 'failed');
  assert.doesNotMatch(JSON.stringify([f.events, f.queued]), /DSML|秘密参数|<｜/u);
  assert.equal(f.requests.length, 2);
});

test('102 AC-2 指定项目限制清单、搜索和后续读取，不透露其他目录或总数', async (t) => {
  const allowed = { ...work(1), path: '10-Projects/alpha/设计.md' };
  const f = notesFixture(
    t,
    [
      [list],
      [['search', { source: 'work', query: '进展' }]],
      [['read', { ref: 'r1', query: '进展' }]],
      '结果',
    ],
    {
      hit: [allowed, work(2), { ...work(3), path: '30-Knowledge/alpha/设计.md' }],
      note: '其他项目的私有提示',
    },
  );
  const turn = await f.ask('只看 Alpha 项目笔记。设计进展如何？');
  assert.equal(turn.state, 'complete');
  assert.deepEqual(listScope(f.requests[0]), ['work']);
  assert.equal(f.actions.length, 3);
  for (const call of f.actions) {
    assert.equal(call[0], 'projects');
    assert.equal(call[2], 'alpha');
    assert.equal(call[7], false);
  }
  assert.doesNotMatch(JSON.stringify(f.requests), /设计摘要[23]|其他项目的私有提示|projectCount/u);
  assert.match(JSON.stringify(f.requests), /设计摘要1/u);
  assert.deepEqual(resultOf(f.requests[1]).projects, [{ project: 'alpha', ref: 'r1' }]);
  assert.equal(agentAccess('之后呢？', [{ question: '整场只看 Alpha 项目笔记。' }]).project, 'alpha');
  assert.equal(
    agentAccess('之后呢？', [{ question: '整场只看 Alpha 项目笔记。' }, { question: '恢复默认范围' }])
      .project,
    undefined,
  );
  assert.equal(agentAccess('只看“Alpha”项目笔记。', []).project, 'alpha');
  assert.equal(agentAccess('解释“只看 Alpha 项目笔记”这句话。', []).project, undefined);
});

test('102 AC-2 只列目录和数量时不提供全文工具，也不开放书架', async (t) => {
  const f = notesFixture(t, [[vaultList()], '完成。']);
  await f.ask('笔记有几份？只列目录和数量，别往下翻。');
  assert.deepEqual(
    f.requests[0].tools.map((x) => x.function.name),
    ['list'],
  );
  assert.deepEqual(listScope(f.requests[0]), ['vault']);
  assert.equal(f.actions.length, 1);
});

test('102 AC-3 第三轮拿到清单，只给最新文档一次读取机会，随后必须回答', async (t) => {
  const f = notesFixture(t, [
    [list],
    [vaultList()],
    listNotes,
    (request) => {
      assert.deepEqual(
        request.tools.map((x) => x.function.name),
        ['read'],
      );
      assert.match(request.messages[0].content, /"mode":"readOnly"/u);
      return [...readSecond(request), readNote('r1'), vaultList(), book];
    },
    '依据所读原文回答。',
  ]);
  const turn = await f.ask('先看项目，再挑一份笔记查原文。');
  assert.equal(turn.state, 'complete');
  assert.equal(f.requests.length, 5);
  assert.equal(f.actions.length, 4);
  assert.equal(f.actions.at(-1)[0].op, 'read');
  const last = f.requests.at(-1);
  assert.deepEqual(last.tools, []);
  assert.match(last.messages[0].content, /查阅已经结束/u);
  assert.deepEqual(
    last.messages
      .filter((m) => m.role === 'tool')
      .slice(-3)
      .map((m) => JSON.parse(m.content).status),
    ['denied', 'denied', 'denied'],
  );
});

test('102 AC-1 工具开始和结束标记被拆在任意位置时都不透露参数，不截断后面的正文', async () => {
  const { visibleText } = await import('../src/main/ai/models/visible-text.ts');
  const xml =
    '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="read">参数</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
  const text = '1 < 2。' + xml + '答完了。' + xml + '结束';
  for (let n = 1; n <= text.length; n++) {
    const filter = visibleText();
    let shown = '';
    for (let i = 0; i < text.length; i += n) {
      shown += filter(text.slice(i, i + n));
      assert.doesNotMatch(shown, /DSML|参数|<｜/u);
    }
    assert.equal(shown + filter('', true), '1 < 2。答完了。结束');
  }
  const interrupted = visibleText();
  assert.equal(interrupted('正文' + xml.slice(0, -12)) + interrupted('', true), '正文');
});

test('102 AC-3 第二轮的清单不延长第三轮搜索，未取得有效文档不追加读取', async (t) => {
  const f = notesFixture(t, [[vaultList()], listNotes, [book], '仅依据已有资料回答。']);
  assert.equal((await f.ask('先看目录，再查书架。')).state, 'complete');
  assert.equal(f.requests.length, 4);
  assert.deepEqual(f.requests.at(-1).tools, []);
  assert.match(f.requests.at(-1).messages[0].content, /查阅已经结束/u);
});
