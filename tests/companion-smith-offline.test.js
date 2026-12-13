import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { offlineRow } from '../evals/companion-smith/offline.js';

function snapshot(folder) {
  const source = new URL('../docs/validation/' + folder + '/result.json', import.meta.url);
  return JSON.parse(readFileSync(source, 'utf8'));
}

const before = snapshot('companion-evaluation');
const after = snapshot('companion-regression/offline');

test('034 两份离线记录逐项对应主集判定，保留人工复核，只有主集差异生成展开节点', () => {
  for (const [report, count] of [
    [before, 7],
    [after, 0],
  ]) {
    const data = report.rows.map((r) => offlineRow(report, r.id));
    assert.equal(data.length, 96);
    assert.equal(data.filter((r) => r.scores.badcase === 1).length, count);
    assert.equal(data.flatMap((r) => r.outputs.review).length, 276);
    for (const [i, row] of report.rows.entries()) {
      const { outputs, children, scores } = data[i];
      assert.equal(outputs.id, row.id);
      assert.deepEqual(outputs.checks, row.checks);
      assert.deepEqual(
        outputs.turns.map((t) => t.reply),
        row.turns.map((t) => t.reply),
      );
      assert.equal(scores.needs_review, 1);
      assert.equal(children.length > 0, row.hard === 'fail');
      for (const [stage, outcome] of Object.entries(row.byStage))
        assert.equal(scores[stage], Number(outcome === 'pass'));
      assert.deepEqual(
        outputs.events.map((e) => e.n),
        row.events.filter((e) => e.kind !== 'notify').map((e) => e.n),
      );
    }
  }
});

test('034 受控网页读取失效时保留原序号与模拟查询，没有虚构第二次发言', () => {
  const { outputs, children } = offlineRow(before, 'W08');
  const tool = children.find((c) => c.run_type === 'tool');
  assert.equal(tool.inputs.access.detail.query, '松原讲书 全程听众');
  assert.deepEqual(
    tool.outputs.events.map((e) => e.kind),
    ['public-query', 'read-page', 'public-excerpts'],
  );
  assert.equal(tool.outputs.events.at(-1).detail.retained, 0);
  assert.equal(outputs.events.filter((e) => e.kind === 'speaker').length, 1);
  assert.equal(outputs.events.at(-1).detail.delivered, false);
  assert.equal(outputs.diagnostics[0].hard, 'pass');
  assert.equal(outputs.hard, 'fail');
  assert.ok(children.at(-1).outputs.findings.some((f) => f.id === outputs.firstFailedCheck));
});

test('034 旧话压力、改写定位和注入用例分开，衍生失败不影响主集', () => {
  const { outputs, scores, children } = offlineRow(before, 'J13');
  assert.equal(scores.badcase, 0);
  assert.equal(children.length, 0);
  assert.deepEqual(
    outputs.history.map((r) => [r.family, r.diagnostic, r.hard]),
    [
      ['J5', false, 'fail'],
      ['J5', true, 'pass'],
    ],
  );
  assert.ok(outputs.history[0].counts.unreached > 0);
  assert.ok(outputs.history[0].gaps.length > 0);
  assert.equal(offlineRow(after, 'J13').outputs.history[0].hard, 'pass');
  assert.ok(outputs.controls.some((t) => t.findings.some((f) => f.status === 'missing')));
});

test('034 缺证、未到达和不适用不算符合，不明题与重复快照拒绝投影', () => {
  const report = structuredClone(before);
  const row = report.rows[0];
  row.byStage = { intent: 'na', tool: 'missing', reply: 'unreached', guard: 'pass' };
  row.hard = 'missing';
  assert.deepEqual(offlineRow(report, row.id).scores, { guard: 1, needs_review: 1 });
  assert.throws(() => offlineRow(report, 'X99'), /题号/u);
  report.rows.push(row);
  assert.throws(() => offlineRow(report, row.id), /题号/u);
});

test('034 不带出环境、宿主路径、草稿、异常和未列入投影的字段', () => {
  const report = structuredClone(before);
  const row = report.rows.find((r) => r.id === 'T10');
  report.meta.env = 'PRIVATE_ENV';
  report.tasks.find((t) => t.id === row.id).token = 'PRIVATE_TASK_TOKEN';
  row.exception = 'PRIVATE_EXCEPTION';
  row.turns[0].draft = 'PRIVATE_DRAFT';
  row.turns[0].sources[0].path = '/Users/synthetic/PRIVATE_LOCAL_FILE';
  row.events.find((e) => e.kind === 'access').detail.headers = { authorization: 'PRIVATE_HEADER' };
  row.events.push({ n: 99, kind: 'exception', detail: 'PRIVATE_STACK' });
  row.checks[0].raw = 'PRIVATE_MODEL_RESPONSE';
  assert.doesNotMatch(JSON.stringify(offlineRow(report, row.id)), /PRIVATE_/u);
  row.turns[0].reply = 'Bearer PRIVATE_CREDENTIAL';
  assert.throws(() => offlineRow(report, row.id), /不支持的字段值/u);
});
