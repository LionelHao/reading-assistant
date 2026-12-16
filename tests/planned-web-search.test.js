import assert from 'node:assert/strict';
import test from 'node:test';
import { answerWithCitations, missingEvidenceNotice } from '../src/main/ai/chains/cited-answer.ts';
import { noDiscussionTrace } from '../src/main/discussion-telemetry.ts';
import { answerWithWebEvidence, prepareWebAnswer } from '../src/main/ai/graphs/public-web.ts';

const question = '帮我上网看看，它跟普通暴雨有什么区别，在中国有哪些例子？';
const policy = { kind: 'desktop', webQuery: 'authorized' };
const rows = [
  { aspect: '普通暴雨有什么区别', localQuery: '暴雨比较', webQuery: '大气河 暴雨 对比' },
  { aspect: '中国有哪些例子', localQuery: '中国案例', webQuery: '中国 大气河 观测' },
  { aspect: '欧洲的气候背景', localQuery: '欧洲档案', webQuery: '欧洲 大气河 历史' },
];
const baseSource = { kind: 'library', title: '书架样本', text: '合成书摘片段', number: 1 };
function web(id) {
  return {
    kind: 'web',
    title: '已核公开网页 ' + id,
    url: 'https://source.example/' + id,
    text: '合成公开网页已读证据 ' + id,
    sourceStart: 0,
    contentHash: 'version' + id,
  };
}
function discussion(search, queries = rows, enabled = () => true) {
  const controller = new AbortController();
  const turn = { question, reply: '', sources: [baseSource] };
  const run = {
    turn,
    retrievalPlan: { scope: 'all', queries },
    publicWeb: { enabled: async () => enabled(), search },
    item: { id: 'book', title: '合成读物' },
    anchor: { text: '大气河属于本次讨论的公开气象现象。' },
    history: [],
    signal: controller.signal,
    tracing: noDiscussionTrace,
    progress: () => {},
    publish: async () => {},
  };
  const prepared = {
    request: { messages: [] },
    aspectEvidence: [{ aspect: rows[0].aspect, sources: [1, 99] }],
  };
  return { run, prepared, controller };
}

test('有限串行地执行三个子问题；本地、跨查询重复来源、未引用候选和部分失败分别处理', async (t) => {
  const calls = [];
  let active = 0;
  const { run, prepared } = discussion(async (query, signal) => {
    signal.throwIfAborted();
    assert.equal(active++, 0);
    try {
      calls.push(query);
      await Promise.resolve();
      if (calls.length === 1) return { sources: [web(1), web(2), web(3)] };
      if (calls.length === 2) return { sources: [web(1)] };
      throw new Error('model-generated query upstream raw content');
    } finally {
      active--;
    }
  });
  const { evidence, request } = await prepareWebAnswer(run, policy, prepared);
  assert.deepEqual(
    calls,
    rows.map((q) => q.webQuery),
  );
  const data = JSON.parse(request.messages.at(-1).content);
  assert.deepEqual(data.aspectEvidence, [
    { aspect: rows[0].aspect, sources: [1, 2, 3] },
    { aspect: rows[1].aspect, sources: [2] },
    { aspect: rows[2].aspect, sources: [] },
  ]);
  assert.deepEqual(run.turn.sources, [baseSource]);
  assert.deepEqual(
    evidence.map((s) => s.number),
    [1, 2, 3],
  );
  assert.doesNotMatch(JSON.stringify(run.turn), /source\.example|欧洲 大气河 历史|upstream/);
  assert.match(request.missingNotice, /第 3 项/);
  const previous = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-synthetic';
  t.after(() => {
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previous;
  });
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        'data: ' +
          JSON.stringify({
            choices: [
              { delta: { content: '有依据的比较。[1][2]\n\n有依据的案例。[2]' }, finish_reason: 'stop' },
            ],
          }) +
          '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  await answerWithWebEvidence(run, request, evidence);
  assert.deepEqual(
    run.turn.sources.map((s) => s.number),
    [1, 2],
  );
  assert.match(run.turn.reply, /第 3 项未取得可核对的直接证据。$/);
  assert.doesNotMatch(JSON.stringify(run.turn), /version2|欧洲 大气河 历史|model-generated query/);
});

test('同义形的相同公开词只调用一次，保留每个要点的证据映射，单个问题也只有一次', async () => {
  for (const queries of [[rows[0]], [rows[0], { ...rows[1], webQuery: '大气河   暴雨 对比 ' }]]) {
    let count = 0;
    const { run } = discussion(async () => {
      count++;
      return { sources: [web(1)] };
    }, queries);
    const { request } = await prepareWebAnswer(run, policy);
    assert.equal(count, 1);
    const data = JSON.parse(request.messages.at(-1).content);
    assert.deepEqual(
      data.aspectEvidence.map((row) => row.sources),
      queries.map(() => [2]),
    );
  }
});

test('模型和历史不可授权，关停、无效词、超额计划及澄清均不出站', async () => {
  let calls = 0;
  const search = async () => {
    calls++;
    return { sources: [web(1)] };
  };
  const { run } = discussion(search);
  run.history = [{ state: 'complete', question: '上一轮请上网搜', reply: '大气河。' }];
  for (const q of ['它的例子呢？', '不要去网上查，请只读选区。', '什么是联网搜索？']) {
    run.turn.question = q;
    await assert.rejects(prepareWebAnswer(run, policy), /计划/);
  }
  const other = discussion(search, [...rows, rows[0]]);
  await assert.rejects(prepareWebAnswer(other.run, policy), /计划/);
  run.turn.question = question;
  run.retrievalPlan.clarification = '请说明主题';
  await assert.rejects(prepareWebAnswer(run, policy), /计划/);
  const blocked = discussion(search, [
    { ...rows[0], webQuery: 'secret=abcdef' },
    { ...rows[1], webQuery: '/Users/x/private' },
  ]);
  await prepareWebAnswer(blocked.run, policy);
  assert.match(blocked.run.turn.searchNote, /缺少可公开/);
  const closed = discussion(search, [rows[0]], () => false);
  await prepareWebAnswer(closed.run, policy);
  assert.match(closed.run.turn.searchNote, /已关闭/);
  assert.equal(calls, 0);
});

test('总时限保留先前结果，明确取消立即中止并禁止余下查询', async (t) => {
  for (const cancelled of [true, false]) {
    const deadline = new AbortController();
    const mock = t.mock.method(AbortSignal, 'timeout', (ms) => {
      assert.equal(ms, 45000);
      return deadline.signal;
    });
    let calls = 0;
    const { run, controller } = discussion(async (_, sig) => {
      calls++;
      if (calls === 1) return { sources: [web(1)] };
      if (cancelled) controller.abort();
      else deadline.abort(new DOMException('timeout', 'TimeoutError'));
      sig.throwIfAborted();
    });
    if (cancelled) await assert.rejects(prepareWebAnswer(run, policy), { name: 'AbortError' });
    else {
      const { evidence } = await prepareWebAnswer(run, policy);
      assert.equal(evidence.length, 2);
      assert.match(run.turn.searchNote, /已到时限/);
    }
    assert.equal(calls, 2);
    mock.mock.restore();
  }
});

test('无证据由宿主直接呈现可公开的缺口，不需要模型请求', async (t) => {
  const { run } = discussion(async () => {
    throw new Error('zero search');
  });
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('zero model');
  });
  const message = missingEvidenceNotice(
    [
      { aspect: '中国有哪些例子', sources: [] },
      { aspect: '不应外显的规划草稿', sources: [] },
    ],
    question,
  );
  let published = 0;
  run.publish = async () => {
    published++;
  };
  const result = await answerWithCitations(
    run,
    { promptId: 'discussion.web_answer', messages: [] },
    [],
    'answer',
    message,
  );
  assert.equal(result, undefined);
  assert.equal(published, 1);
  assert.equal(run.turn.reply, message);
  assert.match(message, /中国有哪些例子/);
  assert.match(message, /第 2 项/);
  assert.doesNotMatch(message, /规划草稿/);
});

test('模型明确表示当前原文不足时保留缺证语义，未知编号和未经验证的事实均不展示', async (t) => {
  const previous = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-synthetic';
  t.after(() => {
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previous;
  });
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: { content: '当前找到的原文不足以回答这个问题。\n\n未验证的事实。[99]' },
                finish_reason: 'stop',
              },
            ],
          }) +
          '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  const { run } = discussion(async () => {
    throw new Error('zero search');
  });
  await answerWithCitations(
    run,
    { promptId: 'discussion.web_answer', messages: [{ role: 'user', content: '合成问题' }] },
    [baseSource],
    'answer',
  );
  assert.equal(run.turn.reply, '当前找到的原文不足以回答这个问题。');
  assert.doesNotMatch(run.turn.searchNote, /undefined|99/);
  assert.match(run.turn.searchNote, /已省略/);
});

test('053 AC-3 人物查证首次与重试按实际去重证据汇总，失败只指向相应要点', async () => {
  const note = '未取得可引用的网页正文。部分候选网页未能取得与主题相关的可引用正文。';
  for (const n of [3, 2, 1]) {
    let calls = 0;
    const { run, prepared } = discussion(
      async () => {
        const i = ++calls;
        return i === n ? { sources: [], note } : { sources: [web(i * 2), web(i * 2 + 1)] };
      },
      rows.slice(0, n),
    );
    const { request } = await prepareWebAnswer(run, policy, prepared);
    const input = JSON.parse(request.messages.at(-1).content);
    assert.equal(input.searchNote, run.turn.searchNote);
    assert.equal(calls, n);
    assert.equal(input.evidence.filter((s) => s.kind === 'web').length, (n - 1) * 2);
    assert.ok(input.searchNote.includes('第 ' + n + ' 项检索'));
    assert.match(input.searchNote, /部分候选网页/);
    if (n === 1) assert.match(input.searchNote, /没有找到可引用/);
    else {
      assert.ok(input.searchNote.includes('取得 ' + (n - 1) * 2 + ' 条'));
      assert.doesNotMatch(input.searchNote, /没有找到|未取得可引用/);
    }
  }
});
