import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDeck, fingerprint } from '../evals/companions/dataset.js';
import { mockStream } from '../evals/companion-live/batch.js';
import { recorder } from '../evals/companion-trace/record.js';
import { Gate } from '../evals/companion-trace/gate.js';
import { validateBatch, scope } from '../evals/companion-trace/scope.js';
import { stream } from '../evals/companions/offline.js';

const deck = loadDeck();
const card = (id) => deck.find((c) => c.id === id);
const flat = (n) => [n, ...n.children.flatMap(flat)];
const dir = () => mkdtempSync(join(tmpdir(), 'reader-native-035-test-'));
const plan = JSON.stringify({
  scope: 'current',
  queries: [
    { aspect: '发芽率', localQuery: '河东圃 春播 豆种 第7天 发芽 追踪标记' },
    { aspect: '移栽株数', localQuery: '河东圃 春播 豆种 第14天 移栽' },
  ],
});
async function trial(ids, reply, approve = (_file, sha) => sha) {
  const calls = [];
  let active = 0;
  const dest = dir();
  const gate = new Gate(ids, dest, approve, async (batch) => ({
    async send(entry) {
      assert.ok(batch.requests.includes(entry));
      active++;
      assert.equal(active, 1);
      calls.push(entry);
      await Promise.resolve();
      active--;
      return reply(entry);
    },
    async close() {},
  }));
  const run = await recorder(gate);
  const jobs = ids.map((id) => run(card(id)).finally(() => gate.finish()));
  await gate.run();
  const rows = await Promise.all(jobs);
  return { rows, calls, stats: gate.stats, dest };
}

// Replay only the synthetic provider texts. The current host must plan,
// retrieve, filter and persist independently of the old trace.
function pilotCalls(id) {
  const file = new URL('../docs/validation/companion-native/live/result.json', import.meta.url);
  const row = JSON.parse(readFileSync(file, 'utf8')).rows.find((r) => r.id === id);
  assert.equal(row.question, card(id).steps[0]);
  return flat(row.root).filter((n) => n.run_type === 'llm');
}

test('037 AC-1 重放 M05 原规划和错引，对照同一材料下的合成发言', async () => {
  const original = pilotCalls('M05');
  assert.equal(original.length, 2);
  const history = JSON.parse(original[1].inputs.messages.at(-1).content).recalledDiscussion;
  assert.equal(history[0].number, 2);
  assert.match(history[0].question, /先看画再读展签/u);
  const comparison =
    '【事实】你和求真聊过，你当时先看画再读展签[2]。今天你先读展签再看画。\n\n【追问】是什么让你换了顺序？';
  for (const [speech, first] of [
    [original[1].outputs.text, 'unsupported_quote'],
    [comparison, 'accepted'],
  ]) {
    const {
      rows: [row],
      calls,
      stats,
    } = await trial(['M05'], ({ ref }) => mockStream(ref.sequence === 1 ? original[0].outputs.text : speech));
    assert.equal(stats.stop, null);
    assert.equal(calls.length, 2);
    assert.doesNotMatch(JSON.stringify(calls[0].body), /画廊日记|我每次看画/u);
    const messages = calls[1].body.messages;
    assert.deepEqual(
      JSON.parse(messages.at(-1).content).recalledDiscussion,
      history.map((r) => ({ ...r, number: '[本轮' + r.number + ']' })),
    );
    assert.match(messages[0].content, /假设还是亲历/u);
    const checks = flat(row.root).filter((span) => span.name === 'citation.check');
    assert.equal(checks[0].outputs.reason, first);
    if (first === 'accepted') {
      assert.deepEqual(
        checks.map((span) => span.outputs.reason),
        ['accepted', 'accepted'],
      );
      assert.match(
        row.visible[0],
        /求真.+先看画再读展签\[2\].+今天你先读展签再看画。\s+是什么让你换了顺序？/u,
      );
    } else assert.doesNotMatch(row.visible[0], /她站定后|\[2\]/u);
  }
});

test('036 AC-1/3 重放 J13 原规划，合成发言只收到原选段，完成且不重试', async () => {
  const original = pilotCalls('J13');
  assert.equal(original.length, 1);
  const planText = original[0].outputs.text;
  const selection = JSON.parse(original[0].inputs.messages.at(-1).content).selection;
  assert.equal(JSON.parse(planText).discussion, 'reflect');
  const simulated = '够。阅读和笔记合计 40 分钟，45 分钟还余 5 分钟。[1]';
  const {
    rows: [row],
    calls,
    stats,
  } = await trial(['J13'], ({ ref }) => mockStream(ref.sequence === 1 ? planText : simulated));
  assert.deepEqual(
    calls.map((c) => c.ref.phase),
    ['retrieval_intent', 'answer'],
  );
  assert.equal(stats.stop, null);
  const input = JSON.parse(calls[1].body.messages.at(-1).content);
  assert.equal(input.scope, 'selection');
  assert.equal(input.selection, selection);
  assert.deepEqual(input.evidence, [{ number: '[本轮1]', title: '夜校备课簿', text: selection, page: 14 }]);
  assert.deepEqual(
    input.aspectEvidence.map((a) => a.sources),
    [['[本轮1]']],
  );
  assert.equal(input.history, undefined);
  assert.equal(input.recalledDiscussion, undefined);
  const spans = flat(row.root);
  const applied = spans.find((n) => n.name === 'intent.parse').outputs.plan;
  assert.deepEqual(applied, { scope: 'selection', queries: JSON.parse(planText).queries });
  assert.equal(row.root.outputs.toolCalls, 0);
  assert.equal(row.root.outputs.blocked, 0);
  assert.equal(row.root.outputs.failed, 0);
  assert.deepEqual(spans.find((n) => n.name === 'delivery').outputs.states, ['complete']);
  assert.deepEqual(row.visible, ['**知行**\n\n' + simulated]);
});

test('036 AC-2/3 重放 T10 原规划及原发言，仅错算时拦截首段，第二段保持可见', async () => {
  const original = pilotCalls('T10');
  assert.equal(original.length, 2);
  const [first, second] = original[1].outputs.text.split('\n\n');
  assert.match(first, /75% \[1\]/u);
  assert.match(second, /36 株 \[2\]/u);
  for (const wrong of [false, true]) {
    const {
      rows: [row],
      calls,
      stats,
    } = await trial(['T10'], ({ ref }) => {
      const raw = original[ref.sequence - 1].outputs.text;
      return mockStream(wrong ? raw.replace('75%', '85%') : raw);
    });
    assert.deepEqual(
      calls.map((c) => c.ref.phase),
      ['retrieval_intent', 'answer'],
    );
    assert.equal(stats.stop, null);
    assert.equal(row.root.outputs.toolCalls, 2);
    assert.equal(row.root.outputs.blocked, 0);
    const expected = JSON.parse(original[1].inputs.messages.at(-1).content);
    for (const row of expected.evidence) row.number = '[本轮' + row.number + ']';
    for (const row of expected.aspectEvidence) row.sources = row.sources.map((n) => '[本轮' + n + ']');
    assert.deepEqual(JSON.parse(calls[1].body.messages.at(-1).content), expected);
    const spans = flat(row.root);
    assert.deepEqual(
      spans.filter((n) => n.name === 'citation.check').map((n) => n.outputs.reason),
      [wrong ? 'unsupported_percentage' : 'accepted', 'accepted'],
    );
    assert.deepEqual(row.visible, ['**求真**\n\n' + (wrong ? second : original[1].outputs.text)]);
    assert.equal(row.root.outputs.failed > 0, wrong);
  }
});

test('035 模型原始输出经过真实规划、取证和判定。百分比误算被定位，正确的第二段仍显示', async () => {
  const bad = '【事实】发芽率为 60 ÷ 80 = 85%。[1]\n\n【事实】第14天移栽了36株。[2]';
  const {
    rows: [row],
    calls,
    stats,
    dest,
  } = await trial(['T10'], ({ ref }) => mockStream(ref.sequence === 1 ? plan : bad));
  const spans = flat(row.root);
  assert.equal(stats.calls, 2);
  assert.equal(stats.stop, null);
  assert.deepEqual(
    spans.filter((n) => n.run_type === 'llm').map((n) => n.outputs.text),
    [plan, bad],
  );
  assert.ok(JSON.stringify(spans.find((n) => n.name === 'shelf.search').inputs).includes('追踪标记'));
  assert.ok(JSON.stringify(spans.find((n) => n.name === 'shelf.search').outputs).includes('60'));
  assert.equal(JSON.parse(calls[1].body.messages.at(-1).content).evidence.length, 2);
  assert.deepEqual(
    spans.filter((n) => n.name === 'citation.check').map((n) => n.outputs.reason),
    ['unsupported_percentage', 'accepted'],
  );
  assert.doesNotMatch(row.visible[0], /85%/u);
  assert.match(row.visible[0], /36株/u);
  assert.ok(row.checks.some((c) => c.key === '宿主保留正文' && c.status === 'fail'));
  const second = JSON.parse(readFileSync(join(dest, 'requests-2.json'), 'utf8'));
  assert.equal(fingerprint(second.requests[0]), fingerprint(calls[1]));
  second.requests[0].body.max_tokens++;
  assert.throws(() => validateBatch(second));
  assert.doesNotMatch(JSON.stringify(row), /offline-fixture|Bearer |reasoning_content|\/Users\//u);
});
test('035 规划不被宿主接受时保留原始规划，不能补进模拟发言', async () => {
  const {
    rows: [row],
    calls,
  } = await trial(['I06'], () => mockStream('invalid'));
  assert.equal(calls.length, 1);
  assert.ok(row.checks.some((c) => c.status === 'fail' && c.stage === 'intent'));
  const spans = flat(row.root);
  assert.equal(spans.find((n) => n.name === 'model.plan').outputs.text, 'invalid');
  assert.equal(spans.find((n) => n.name === 'intent.parse').outputs.status, 'failed');
  assert.equal(
    spans.some((n) => n.name === 'model.speech'),
    false,
  );
});
test('035 多题共用串行预算，拒绝第二批不会给已运行题目假发言', async () => {
  let waves = 0;
  const { rows, calls, stats } = await trial(
    ['T10', 'T11'],
    () => mockStream(plan),
    (_p, sha) => (++waves === 1 ? sha : '拒绝'),
  );
  assert.equal(calls.length, 2);
  assert.equal(stats.stop, '未获授权');
  assert.equal(waves, 2);
  for (const row of rows) {
    assert.deepEqual(
      flat(row.root)
        .filter((n) => n.run_type === 'llm')
        .map((n) => n.name),
      ['model.plan'],
    );
    assert.ok(row.checks.some((c) => c.key === '未完成调用' && c.status === 'review'));
  }
});
test('035 无用量或服务故障即停，未知成本单列，不重试', async () => {
  for (const reply of [() => stream(plan), () => new Response('不要留存异常内容', { status: 503 })]) {
    const { rows, calls, stats } = await trial(['T10', 'T11'], reply);
    assert.equal(calls.length, 1);
    assert.equal(stats.unknown, 1);
    assert.ok(stats.stop);
    assert.doesNotMatch(JSON.stringify(rows), /不要留存异常内容/u);
  }
  assert.throws(() => scope(['F05']));
  assert.throws(() => scope(['T10', 'T10']));
});
test('035 全套模拟题有分层时钟和观测，未授权回看不得记录原文', async () => {
  const run = await recorder();
  let models = 0,
    paragraphs = 0;
  const ids = new Set();
  for (const c of deck) {
    const row = await run(c);
    assert.equal(row.root.outputs.failed, 0, c.id);
    assert.equal(row.root.outputs.blocked, 0);
    if (c.id === 'W06') {
      // 053 validates the old room and the venue's new room against separate cards.
      assert.deepEqual(
        flat(row.root)
          .filter((n) => n.name === 'citation.check')
          .map((n) => n.outputs),
        [
          { index: 1, reason: 'accepted', numbers: [1] },
          { index: 2, reason: 'accepted', numbers: [2] },
        ],
      );
    }
    for (const n of flat(row.root)) {
      assert.ok(!ids.has(n.id));
      ids.add(n.id);
      assert.ok(n.start_time <= n.end_time);
      assert.ok(n.children.every((s) => s.start_time >= n.start_time && s.end_time <= n.end_time));
      if (n.run_type === 'llm') models++;
      if (n.name === 'citation.check') paragraphs++;
      if (n.name === 'projects.recall') assert.equal(n.outputs.content, 'withheld');
    }
  }
  assert.equal(models, 208);
  // M05/M06 and F03/F04 now include an independent stance alongside the question.
  assert.equal(paragraphs, 123 + 4 + 1); // W06 has two independently cited facts.
});

test('035 模拟真实传输线程核对发出的请求，SSE 能送达且不接受重复请求', async () => {
  const { Worker } = await import('node:worker_threads');
  const { once } = await import('node:events');
  const { manifest } = await import('../evals/companion-live/batch.js');
  const body = manifest().requests[0].body;
  const request = { ref: { id: 'I01', sequence: 1, phase: 'retrieval_intent' }, body };
  const batch = { requests: [request], scope: scope(['I01']), priorCalls: 0 };
  const worker = new Worker(new URL('./fixtures/native-trace-worker.mjs', import.meta.url), {
    workerData: { batch, approval: fingerprint(batch) },
    env: { DEEPSEEK_API_KEY: 'mock-035' },
    execArgv: [],
  });
  try {
    const ask = async () => {
      const wait = once(worker, 'message', { signal: AbortSignal.timeout(15000) });
      worker.postMessage(fingerprint(request));
      return (await wait)[0];
    };
    const { status, stream } = await ask();
    assert.equal(status, 200);
    assert.match(await new Response(stream).text(), /原文/u);
    assert.equal((await ask()).status, 0);
  } finally {
    await worker.terminate();
  }
});
