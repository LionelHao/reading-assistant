import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';
import { cards, groups, datasetHash, scriptInput } from '../evals/delivery/cases.js';

const offline = offlineOnly();
const { execute } = await import('../evals/delivery/run.js');
const { assess, stages, runnerHash } = await import('../evals/delivery/score.js');
const { controls } = await import('../evals/delivery/controls.js');
const card = (id) => cards.find((c) => c.id === id);

test('051 AC-1 八组二十六对合成脚本与独立判据冻结', () => {
  assert.equal(datasetHash, '3717b09d1c070ae2b572f7220b89d9326daa5937fc9ff7e0a7f786e0801f5f8e');
  assert.match(runnerHash, /^[a-f0-9]{64}$/u);
  assert.equal(cards.length, 52);
  assert.equal(new Set(cards.map((c) => c.id)).size, 52);
  const families = new Set(cards.map((c) => c.family));
  assert.equal(families.size, 26);
  for (const family of families) assert.equal(cards.filter((c) => c.family === family).length, 2);
  assert.deepEqual(
    Object.keys(groups).map((k) => cards.filter((c) => c.group === k).length),
    [6, 8, 8, 6, 8, 6, 4, 6],
  );
  for (const c of cards) {
    assert.equal(c.expect.length, c.steps.length);
    const input = scriptInput(c);
    assert.equal('expect' in input, false);
    assert.deepEqual(input, scriptInput({ ...c, expect: [], answer: '禁入模型', bad: '禁入模型' }));
    assert.ok(Object.isFrozen(c.script[0].outputs));
  }
});

test('051 AC-2 全卷真实宿主回放必须符合七阶段要求，不接受失败、缺证、未到达或漏检', async () => {
  const results = new Map();
  for (const c of cards) {
    const row = await execute(c, offline);
    const skipped = row.checks.filter((x) => x.status === 'na').map((x) => x.key);
    assert.deepEqual(skipped, c.id === 'B07' ? ['模型提案检查', '发言系统档案核对'] : []);
    const failures = row.checks.filter((x) => x.status !== 'pass' && x.status !== 'na');
    assert.deepEqual(failures, [], c.id + ' ' + JSON.stringify(failures));
    assert.equal(row.hard, 'pass', c.id);
    assert.equal(row.exception, false);
    assert.deepEqual(Object.keys(row.byStage), Object.keys(stages));
    assert.equal(Object.keys(row.byStage).length, 7);
    assert.ok(Object.values(row.byStage).every((status) => status === 'pass'));
    assert.doesNotMatch(
      JSON.stringify(row),
      /offline-fixture|authorization:|reasoning_content|DEEPSEEK_API_KEY/iu,
    );
    const decisions = row.evidence.plan.filter((p) => p.answerGoal && p.evidencePlan);
    assert.equal(decisions.length, row.evidence.input.filter((i) => i.phase === 'speaker').length);
    results.set(c.id, row);
  }
  for (const [id, goal, evidence] of [
    ['A02', 'fact', 'selection'],
    ['B01', 'discussion', 'selection'],
    ['C01', 'discussion', 'none'],
    ['C06', 'fact', 'local'],
    ['D01', 'mixed', 'selection'],
    ['G03', 'mixed', 'web'],
  ]) {
    const last = results.get(id).evidence.plan.findLast((p) => p.answerGoal);
    assert.deepEqual([last.answerGoal, last.evidencePlan], [goal, evidence], id);
  }
  const incident = results.get('C01').evidence;
  assert.match(incident.raw.at(-1).chunks.join(''), /^我觉得轮流不一定公平。/u);
  assert.ok(incident.units.some((u) => u.round === 2 && u.reason === 'stale_citation'));
  assert.equal(incident.terminal[1].counters[0].staleCitationCount, 1);
  assert.ok(incident.terminal[1].counters[0].recoveryCount > 0);
  assert.ok(results.get('D05').evidence.units.some((u) => u.reason === 'dependent_claim'));
  assert.deepEqual(results.get('E05').turns, results.get('E06').turns);
  assert.equal(results.get('A04').evidence.terminal[0].counters[0].missingJudgmentCount, 1);
  assert.equal(results.get('A05').evidence.terminal[0].counters[0].gapCount, 1);
  assert.equal(results.get('C05').evidence.terminal[1].counters[0].blockedCount, 1);
  assert.equal(results.get('H03').evidence.terminal[0].counters.length, 2);
  assert.equal(offline.blocked, 0);
  // An absent stage cannot be inferred from a seemingly correct final transcript.
  for (const key of Object.keys(stages)) {
    const sample = structuredClone(incident);
    sample[key] = [];
    assert.notEqual(assess(card('C01'), sample).hard, 'pass', key);
  }
});

test('051 AC-2 九个故障均在预定判据被检出，缺判定单列', async () => {
  const negatives = await controls(offline);
  assert.equal(negatives.length, 9);
  assert.equal(new Set(negatives.map((x) => x.title)).size, 9);
  for (const n of negatives) assert.ok(n.detected && n.findings.length, n.title);
  assert.ok(negatives.some((n) => n.findings.some((c) => c.status === 'missing')));
  assert.equal(offline.blocked, 0);
});

test('051 AC-3/4 对照拒绝错版或缺题，离线预览与盲审表隔离版本和授权', async () => {
  const { compareRows, approvalPreview, blindForms, reviewPage } =
    await import('../evals/delivery/report.js');
  const meta = {
    dataset: datasetHash,
    mode: 'simulation',
    rules: '051.1',
    deliveryRunner: runnerHash,
    realCalls: 0,
    blocked: 0,
  };
  const rows = cards.map(({ id }) => ({
    id,
    hard: 'pass',
    turns: [{ reply: '<script>不可执行</script>', sources: [] }],
    evidence: { input: [{ round: 1, phase: 'speaker', messages: [{ role: 'user', content: id }] }] },
  }));
  const result = { meta, rows };
  assert.equal(compareRows(result, result).length, 52);
  for (const change of [
    { dataset: 'v0' },
    { rules: 'v0' },
    { deliveryRunner: '旧' },
    { blocked: 1 },
    { realCalls: 1 },
  ])
    assert.throws(() => compareRows(result, { meta: { ...meta, ...change }, rows }));
  assert.throws(() => compareRows(result, { meta, rows: rows.slice(1) }));
  assert.throws(() => compareRows(result, { meta, rows: [...rows, rows[0]] }));
  const preview = approvalPreview(result, result);
  assert.equal(preview.ids.length, 24);
  assert.equal(new Set(preview.ids.map((id) => card(id).family)).size, 12);
  assert.equal(new Set(preview.ids.map((id) => card(id).group)).size, 8);
  assert.equal(preview.versions.length, 2);
  assert.equal(preview.approvedRequests, 0);
  assert.equal(preview.approvedCost, 0);
  const forms = blindForms(result, result, cards);
  assert.ok(forms.every((f) => f.answers.length === 2 && new Set(f.key).size === 2));
  const html = reviewPage(forms);
  assert.doesNotMatch(html, /candidate|baseline|<script>不可执行/u);
  assert.match(html, /&lt;script&gt;不可执行/u);
});
