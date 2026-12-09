import assert from 'node:assert/strict';
import test from 'node:test';
import { toDocuments } from '../src/main/ai/rag/documents.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { runRagGraph } from '../src/main/ai/rag/graph.ts';

const question = '怎样更新清单？';
const hits = splitDocuments(
  toDocuments({
    source: 'demo.md',
    kind: 'markdown',
    title: '练习',
    text: '执行 node scripts/check-prompts.js --update 更新提示词清单。',
  }),
);
const signal = new AbortController().signal;
const shortPath = ['retrieve', 'assess'];
const fullPath = [...shortPath, 'generate', 'verify'];

test('教学 10 · 默认只显示命中的编号证据，限定返回字段', async (t) => {
  const retrieve = t.mock.fn(async () => hits);
  const result = await runRagGraph('  ' + question, { retrieve }, signal);
  assert.equal(retrieve.mock.callCount(), 1);
  assert.deepEqual(retrieve.mock.calls[0].arguments, [question, signal]);
  assert.deepEqual(result.steps, shortPath);
  assert.equal(result.status, 'preview');
  assert.equal(result.answer, '');
  assert.equal(result.sources[0].text, hits[0].pageContent);
  assert.equal(result.sources[0].number, 1);
  assert.deepEqual(Object.keys(result).sort(), ['answer', 'sources', 'status', 'steps']);
});

test('教学 10 · 无命中时即使允许生成也直接结束', async (t) => {
  const generate = t.mock.fn(async () => '不应调用');
  const result = await runRagGraph(question, { retrieve: async () => [], generate }, signal);
  assert.equal(result.status, 'insufficient');
  assert.deepEqual(result.steps, shortPath);
  assert.deepEqual(result.sources, []);
  assert.equal(generate.mock.callCount(), 0);
});

test('教学 10 · 有证据时生成一次，引用不合格时隐藏整份草稿', async (t) => {
  for (const [draft, status] of [
    ['执行更新脚本。[1]', 'answered'],
    ['保密草稿 [2]', 'invalid'],
    ['证据不足', 'insufficient'],
  ]) {
    const generate = t.mock.fn(async () => draft);
    const result = await runRagGraph(question, { retrieve: async () => hits, generate }, signal);
    assert.equal(generate.mock.callCount(), 1);
    assert.deepEqual(generate.mock.calls[0].arguments, [{ question, sources: result.sources }, signal]);
    assert.deepEqual(result.steps, fullPath);
    assert.equal(result.status, status);
    if (status === 'answered') assert.equal(result.answer, draft);
    assert.doesNotMatch(JSON.stringify(result), /保密草稿/);
    assert.deepEqual(Object.keys(result).sort(), ['answer', 'sources', 'status', 'steps']);
  }
});

test('教学 10 · 问题为空或提前取消时不检索，检索中取消后不生成', async (t) => {
  const controller = new AbortController();
  const retrieve = t.mock.fn(async () => {
    controller.abort();
    return hits;
  });
  const generate = t.mock.fn(async () => '不应调用');
  const ports = { retrieve, generate };
  await assert.rejects(runRagGraph(' ', ports, signal), /问题/);
  await assert.rejects(runRagGraph(question, ports, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(retrieve.mock.callCount(), 0);
  await assert.rejects(runRagGraph(question, ports, controller.signal), { name: 'AbortError' });
  assert.equal(retrieve.mock.callCount(), 1);
  assert.equal(generate.mock.callCount(), 0);
});

test('教学 10 · 生成中取消不交付迟到的回复，服务出错不重试', async (t) => {
  const controller = new AbortController();
  const retrieve = async () => hits;
  const cancel = t.mock.fn(async () => {
    controller.abort();
    return '迟到的回答。[1]';
  });
  await assert.rejects(runRagGraph(question, { retrieve, generate: cancel }, controller.signal), {
    name: 'AbortError',
  });
  assert.equal(cancel.mock.callCount(), 1);
  const fail = t.mock.fn(async () => {
    throw new Error('模拟服务失败');
  });
  await assert.rejects(runRagGraph(question, { retrieve, generate: fail }, signal), /模拟服务失败/);
  assert.equal(fail.mock.callCount(), 1);
  const generate = t.mock.fn(async () => '不应调用');
  await assert.rejects(runRagGraph(question, { retrieve: fail, generate }, signal), /模拟服务失败/);
  assert.equal(fail.mock.callCount(), 2);
  assert.equal(generate.mock.callCount(), 0);
});
