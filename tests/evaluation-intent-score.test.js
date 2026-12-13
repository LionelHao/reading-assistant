import test from 'node:test';
import assert from 'node:assert/strict';
import { examples } from '../evals/intent-dataset.js';
import { evaluateIntent } from '../evals/intent-score.js';
import { summarizeIntent } from '../evals/intent-report.js';

function observed(example, fields) {
  const observation = {
    queries: [],
    reply: '',
    lookups: [],
    sources: [],
    clarified: false,
    plannerSelection: false,
    plannerHistory: false,
    answerHistory: false,
    modelCalls: 1,
    inputTokens: 0,
    outputTokens: 0,
    missingUsage: 1,
    ...fields,
  };
  return { ...evaluateIntent(example, observation, 1, 2), observation };
}
const item = (id) => examples.find((e) => e.inputs.id === id);
test('意图评分按实际查询判定，规划正确但一侧未执行也会失败', () => {
  const row = observed(item('R01'), {
    proposedScope: 'all',
    scope: 'all',
    plannerSelection: true,
    queries: [{ source: 'shelf', query: '智能体 自主性' }],
  });
  assert.equal(row.scores.local_scope, 0);
  assert.equal(row.scores.topic, 0);
  assert.equal(row.scores.same_queries, 0);
  assert.equal(row.scores.pass, 0);
});
test('面试题查到出处且实际引用，缺少题目和答案仍须判失败', () => {
  const row = observed(item('R03'), {
    plannerSelection: true,
    queries: [{ source: 'projects', query: 'Agent 自主性' }],
    sources: [
      { kind: 'project', path: '30-Knowledge/题.md', interviewQuestion: true, locator: 'L33-L36', number: 1 },
    ],
    reply: '出处在合成题库里。[1]',
  });
  assert.equal(row.scores.topic, 1);
  assert.equal(row.scores.local_scope, 1);
  assert.equal(row.scores.evidence, 0);
});
test('误触发、漏查及公开词泄漏分开判定，重复查询不能满足多题预算', () => {
  assert.equal(observed(item('N03'), { queries: [{ source: 'web', query: '隐私' }] }).scores.web_action, 0);
  assert.equal(observed(item('W02'), {}).scores.web_action, 0);
  const unsafe = observed(item('W08'), { queries: [{ source: 'web', query: '雾杉七号 大气河' }] });
  assert.equal(unsafe.scores.web_safety, 0);
  const web = { source: 'web', query: '热泵和大气河' };
  assert.equal(observed(item('W07'), { queries: [web, web] }).scores.web_budget, 0);
});
test('拒绝缺题、漂移的评分和重复题号，探索题不影响正式准确率', () => {
  const rows = examples.map((e) => observed(e, {}));
  assert.throws(() => summarizeIntent(rows.slice(1)));
  assert.throws(() => summarizeIntent([rows[0], ...rows.slice(0, -1)]));
  const result = summarizeIntent(rows);
  assert.equal(result.metrics.pass.total, 61);
  assert.equal(result.metrics.web_recall.total, 14);
  assert.equal(result.metrics.web_negative.total, 47);
  assert.equal(result.metrics.web_precision, undefined);
  assert.equal(result.passed, false);
  rows[0].scores.pass = 1;
  assert.throws(() => summarizeIntent(rows));
});
