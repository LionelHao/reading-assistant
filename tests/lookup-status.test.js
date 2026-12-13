import assert from 'node:assert/strict';
import test from 'node:test';
import { lookupLabels } from '../src/renderer/lookup-status.js';
import { serializeEvidence } from '../src/main/domain/evidence.ts';

test('新讨论明确标注每个来源的执行结果，旧讨论保留原计数的含义', () => {
  const label = (shelfMatches, projectMatches, more = {}, lookupVersion = 2) =>
    lookupLabels({ lookupVersion, lookups: [{ shelfMatches, projectMatches, ...more }] })[0];
  assert.equal(label(0, 2), '书架已查询，未命中 · 知识库命中 2 条');
  assert.equal(label(null, 0), '书架未查询 · 知识库已查询，未命中');
  assert.equal(label(1, null, { shelfScope: 'current' }), '当前文档命中 1 条 · 知识库未查询');
  assert.equal(label(null, null, { projectUnavailable: true }), '书架未查询 · 知识库查询未完成');
  assert.equal(label(3, 0, {}, 1), '书架候选 3 条（旧记录） · 知识库查询状态未记录');
  assert.deepEqual(lookupLabels({ lookupVersion: 2 }), []);
});

test('原题证据保留长答案至限定长度，普通资料仍用原有摘录长度', () => {
  const text = '题'.repeat(2500) + '结尾答案';
  const row = { kind: 'project', number: 1, text, title: '面试题' };
  assert.equal(serializeEvidence([{ ...row, interviewQuestion: true }])[0].text, text);
  assert.equal(serializeEvidence([row])[0].text.length, 850);
});
