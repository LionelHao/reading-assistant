import test from 'node:test';
import assert from 'node:assert/strict';
import { sourcesForTransfer } from '../src/main/web-citation.js';
import { agentAccess } from '../src/main/ai/graphs/agent-access.ts';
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
    assert.equal(String(url), 'https://reading.invalid/chat/completions');
    const request = JSON.parse(init.body);
    requests.push(request);
    const reply = answers.shift();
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
