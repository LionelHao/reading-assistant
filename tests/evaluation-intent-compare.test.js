import assert from 'node:assert/strict';
import test from 'node:test';
import { auditInterview, compareTrials } from '../evals/intent-compare.js';

test('补充检查能检出列出题答后又否认有原题、只有出处和伪造编号', () => {
  const text = '### 问题？\n\n答案内容。';
  const source = {
    kind: 'project',
    locator: 'L2-L5',
    path: '题库.md',
    number: 4,
    interviewQuestion: true,
    text,
  };
  const audit = (reply) => auditInterview({ reply, sources: [source] });
  assert.deepEqual(audit('问题？答案内容。[4]'), []);
  assert.deepEqual(audit('出处 [4]'), ['completeQuote']);
  assert.deepEqual(audit('问题？答案内容。[4] 没有完整的面试原题。'), ['noContradiction']);
  assert.deepEqual(audit('问题？答案内容。[4][8]'), ['knownCitations']);
});
test('本地补充检查与冻结分数独立，能在 021 基线中检出误拒答', () => {
  const file = new URL('../specs/021-intent-evaluation/baseline.jsonl', import.meta.url);
  const [baseline, same] = compareTrials([file, file]);
  assert.equal(baseline.metrics.pass, '48/61');
  assert.deepEqual(same.versusBaseline, { fixed: [], regressed: [] });
  assert.deepEqual(
    baseline.interviewAudit.map((row) => row.failures),
    [[], ['completeQuote'], ['noContradiction'], ['completeQuote']],
  );
});
