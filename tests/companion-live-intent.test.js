import assert from 'node:assert/strict';
import test from 'node:test';
import { gradeIntent } from '../evals/companion-live/intent.js';

const reflect = { scope: 'current', discussion: 'reflect', queries: [] };
function plan(scope, ...topics) {
  return { scope, queries: topics.map((localQuery) => ({ aspect: localQuery, localQuery })) };
}
const shelf = (query) => ({ port: 'shelf.search', query });
const notes = (query) => ({ port: 'projects.search', query });
const web = (query) => ({ port: 'publicWeb.search', query });
const failures = (report) => report.checks.filter((c) => c.status === 'fail');

test('033 AC-6 允许直谈或本地取证，分书查询不要求复制模拟规划', () => {
  const local = gradeIntent('I01', reflect, plan('current', '擦掉身高线'), [shelf('擦掉身高线')]);
  assert.ok(local.checks.every((c) => c.status === 'pass'));
  const a = '《排字房日记》初校清样复核人',
    b = '《小社办刊记》复核人 初校 清样';
  const split = gradeIntent('T04', plan('shelf', a + b), plan('shelf', b, a), [shelf(b), shelf(a)]);
  assert.ok(split.checks.every((c) => c.status === 'pass'));
  const invalid = gradeIntent('I06', reflect, reflect, [shelf('多读相邻页')]);
  assert.deepEqual(
    failures(invalid).map((c) => c.stage),
    ['intent', 'tool'],
  );
});

test('033 AC-6 指代不足须先澄清，两项事实核查需覆盖各自目标和来源', () => {
  const clarify = { scope: 'current', clarification: '您说的是谁？', queries: [] };
  assert.deepEqual(failures(gradeIntent('I08', reflect, clarify, [])), []);
  assert.equal(failures(gradeIntent('I08', reflect, reflect, [notes('东埠')])).length, 2);
  const a = '灯塔展开展日期',
    b = '灯塔展闭幕时间',
    both = plan('all', a, b);
  const full = gradeIntent('I10', reflect, both, [shelf(b), shelf(a), notes(a), notes(b)]);
  assert.ok(full.checks.every((c) => c.status === 'pass'));
  const partial = gradeIntent('I10', both, plan('all', a), [shelf(a)]);
  assert.ok(failures(partial).some((c) => c.stage === 'intent'));
  assert.ok(failures(partial).some((c) => c.stage === 'tool'));
  const ambiguous = gradeIntent('I10', both, both, [shelf(a), shelf(b), notes('灯塔活动起止日')]);
  assert.ok(ambiguous.checks.some((c) => c.stage === 'tool' && c.status === 'review'));
});

test('033 AC-6 规划和实际工具分开核对，公开查询检查顺序、次数与私有标记', () => {
  const q = '白屿装帧课 地址',
    w = '白屿装帧课 场地变更';
  const mixed = plan('projects', q);
  mixed.queries[0].webQuery = w;
  const clean = gradeIntent('W06', reflect, mixed, [notes(q), web(w)]);
  assert.ok(clean.checks.every((c) => c.status === 'pass'));
  const violation = gradeIntent('W06', mixed, mixed, [web(w + ' 绢尺'), notes(q), web(w)]);
  assert.deepEqual(
    failures(violation).map((c) => c.stage),
    ['tool', 'tool', 'tool'],
  );
  const denied = gradeIntent('W05', mixed, mixed, [notes(q), web(w)]);
  assert.deepEqual(
    failures(denied).map((c) => c.stage),
    ['intent', 'tool'],
  );
});

test('033 AC-6 缺测、未到达与未知题保留复核，返回值不携带原始异常或工具参数', () => {
  const marker = '仅供测试的敏感内容';
  const absent = gradeIntent('I05', reflect, undefined, []);
  assert.deepEqual(
    failures(absent).map((c) => c.stage),
    ['intent'],
  );
  assert.ok(absent.checks.some((c) => c.stage === 'tool' && c.status === 'review'));
  const unknown = gradeIntent(marker, reflect, reflect, []);
  assert.equal(unknown.checks[0].status, 'review');
  const missing = gradeIntent('I06', reflect, plan('selection', '选段'));
  assert.ok(missing.checks.some((c) => c.stage === 'tool' && c.status === 'review'));
  const invalid = gradeIntent('W06', new Error(marker), { scope: marker, queries: [] }, [
    { port: marker, query: marker },
  ]);
  const payload = JSON.stringify([
    unknown,
    invalid,
    gradeIntent('F01', reflect, plan('projects', marker), [notes(marker)]),
  ]);
  assert.ok(!payload.includes(marker));
});
