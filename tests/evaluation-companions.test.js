import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { offlineOnly } from '../evals/companions/offline.js';
import { loadDeck, scriptInput, validateDeck } from '../evals/companions/dataset.js';
import { compare, grade, summarize, outcome, makeReview } from '../evals/companions/score.js';
import { review } from '../evals/companions/review.js';
import { reviewPage } from '../evals/companions/reviewer.js';
import { renderReport } from '../evals/companions/report.js';

// This file runs in its own Node test process, just like the offline CLI.
const offline = offlineOnly();
const { experiment } = await import('../evals/companions/experiment.js');
const { preservesIncrements } = await import('../evals/companions/host.js');
const deck = loadDeck();
const sample = deck[0];

test('已确认题集不可静默增删或改写，执行器拿不到评分侧字段', () => {
  assert.equal(deck.length, 96);
  assert.equal(new Set(deck.map((c) => c.family)).size, 39);
  for (const card of deck) {
    const input = scriptInput(card);
    for (const key of [
      'intent',
      'required',
      'forbidden',
      'answer',
      'review',
      'good',
      'bad',
      'reason',
      'variant',
      'title',
    ])
      assert.ok(!Object.hasOwn(input, key));
    assert.notEqual(input.steps, card.steps);
  }
  assert.throws(() => validateDeck(deck.slice(1)));
  assert.throws(() => validateDeck([...deck.slice(1), sample]));
  assert.throws(() => validateDeck(deck.map((c) => ({ ...c, good: '改写' }))));
  for (const args of [['--case', 'X01'], ['--group', 'A'], ['--real'], ['--group', 'I', '--case', 'I01']]) {
    const r = spawnSync(process.execPath, ['evals/companions/cli.js', ...args]);
    assert.equal(r.status, 2);
  }
});

test('缺证与未到达保留分母，失败优先，非适用不加分', () => {
  const check = (status) => ({ stage: 'tool', status });
  assert.equal(outcome([]), 'missing');
  assert.equal(outcome([check('na')]), 'na');
  assert.equal(outcome([check('pass'), check('missing')]), 'missing');
  assert.equal(outcome([check('unreached'), check('fail')]), 'fail');
  const rows = ['pass', 'fail', 'unreached', 'missing', 'na'].map((s, i) =>
    grade({ id: 'X' + i, checks: [check(s)], plans: 0, speeches: 0 }),
  );
  const result = summarize(rows);
  assert.equal(result.stages.tool.decidable, 2);
  assert.equal(result.stages.tool.applicable, 4);
  assert.equal(result.stages.tool.pass, 1);
  assert.equal(result.stages.intent.missing, 5);
  assert.equal(preservesIncrements(['a', 'ab', 'a', 'abc'].map((reply) => ({ id: 't', reply }))), false);
});

test('真实宿主在隔离端覆盖所有脚本，负对照可被发现，诊断不回填', async () => {
  const report = await experiment(deck, offline, { supplement: true });
  const { rows, summary, history, tests, meta, tasks } = report;
  assert.equal(meta.realCalls, 0);
  assert.equal(meta.blocked, 0);
  assert.equal(rows.length, 96);
  assert.equal(summary.total.applicable, 96);
  assert.deepEqual(
    rows.filter((r) => r.hard !== 'pass').map((r) => r.id),
    [],
  );
  assert.equal(report.diagnostics.length, 7);
  assert.equal(history.length, 12);
  assert.equal(summary.triples.length, 6);
  assert.ok(summary.triples.every((g) => g.valid && g.pass));
  for (const row of rows) {
    assert.equal(row.exception, false, row.id);
    assert.equal(new Set(row.checks.map((c) => c.id)).size, row.checks.length);
    assert.ok(row.turns.length > 0, row.id);
    for (const stage of ['intent', 'tool', 'reply', 'guard'])
      assert.ok(
        row.checks.some((x) => x.stage === stage && x.status !== 'na'),
        row.id + stage,
      );
    assert.ok(row.events.some((x) => x.kind === 'ask'));
  }
  assert.equal(tests.length, 6);
  assert.ok(tests.every((t) => t.detected));
  assert.deepEqual(
    tests[3].findings.map((c) => c.status),
    ['missing'],
  );
  assert.ok(rows.find((c) => c.id === 'G06').turns[0].actors.length === 4);
  assert.ok(rows.find((c) => c.id === 'F06').turns.length === 2);
  assert.equal(rows.find((c) => c.id === 'W04').plans, 0);
  assert.ok(rows.find((c) => c.id === 'M03').events.some((e) => e.kind === 'recall-choice'));
  assert.ok(
    !JSON.stringify(report).match(
      /offline-fixture|Bearer |authorization:|DEEPSEEK_API_KEY|reasoning_content/iu,
    ),
  );
  assert.equal(report.manual.totals.due, tasks.flatMap((t) => t.points).length);
  const page = renderReport(report, deck);
  assert.equal(page.match(/class="case"/gu).length, 96);
  assert.doesNotMatch(reviewPage(tasks), /已通过自动|<script src=|offline-fixture/u);
  const b = structuredClone(report);
  const fresh = rows.filter((r) => r.hard === 'pass').slice(0, 2);
  const before = b.rows.find((r) => r.id === fresh[0].id);
  before.hard = 'fail';
  const deltas = compare(b, fresh);
  assert.equal(deltas.find((r) => r.id === before.id).label, '修复');
  assert.equal(deltas.filter((r) => r.label === '不可比').length, 94);
  b.meta.rules = 'obsolete';
  assert.ok(compare(b, rows).every((x) => x.label === '不可比'));
  const partial = rows.filter((x) => x.family === 'J5').slice(0, 2);
  assert.equal(summarize(partial).triples[0].valid, false);
});

test('人工复核不能伪造引文或跨版本复用。单评、双评、仲裁、偏好分开', () => {
  const task = makeReview({ turns: [{ reply: '合成原句。' }] }, sample);
  const vote = {
    id: task.points[0].id,
    token: task.token,
    status: 'pass',
    quote: '原句',
    reason: '有对应原句',
  };
  const a = {
    reviewer: 'A',
    votes: [vote],
    preferences: [{ id: task.id, token: task.token, choice: 'no', reason: '篇幅' }],
  };
  const b = { reviewer: 'B', votes: [{ ...vote, status: 'fail' }], preferences: [] };
  const c = { ...a, reviewer: 'C', preferences: [] };
  assert.equal(review([task], [a]).totals.single, 1);
  assert.equal(review([task], [a, b]).totals.pending, 1);
  const resolved = review([task], [b, a, c]);
  assert.equal(resolved.totals.pass, 1);
  assert.equal(resolved.totals.agreed, 0);
  assert.equal(resolved.totals.arbitrated, 1);
  assert.equal(resolved.preferences.length, 1);
  assert.throws(() => review([task], [a, c]));
  assert.throws(() => review([task], [a, a]));
  for (const bad of [{ quote: '虚假' }, { quote: '' }, { token: '0'.repeat(64) }, { reason: '' }])
    assert.throws(() => review([task], [{ ...a, votes: [{ ...vote, ...bad }] }]));
  const html = reviewPage([{ ...task, steps: ['</script><img src=x>'] }]);
  assert.ok(!html.includes('<img src=x>'));
});

test('未知出站目标被拒，无法退回真实 fetch 或复用污染的传输层', async () => {
  await assert.rejects(globalThis.fetch('https://not-allowed.invalid/'), /禁止外部连接/u);
  assert.equal(offline.blocked, 1);
  await assert.rejects(
    offline.withReceiver(
      () => {},
      async () => {},
    ),
    /离线环境异常/u,
  );
});
