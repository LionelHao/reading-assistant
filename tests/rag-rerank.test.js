import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { toDocuments } from '../src/main/ai/rag/documents.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { runRagGraph } from '../src/main/ai/rag/graph.ts';
import { rerank } from '../src/main/ai/rag/rerank.ts';

const candidates = splitDocuments(
  Array.from(
    { length: 30 },
    (_, i) =>
      toDocuments({
        kind: 'txt',
        source: 'doc-' + i,
        title: '标题',
        text: '片段 ' + i,
      })[0],
  ),
);
const signal = new AbortController().signal;

test('第 13 课 · 原第 30 名进入第一位，其余同分保序，生成预览与模拟引用只看到新前五', async (t) => {
  const question = '清单';
  const scorer = t.mock.fn(async (query, passages, abort) => {
    assert.equal(query, question);
    assert.equal(abort, signal);
    assert.deepEqual(
      passages,
      candidates.map((c) => c.pageContent),
    );
    return [...Array(29).fill(-3), -1];
  });
  const top = await rerank(question, candidates, signal, scorer);
  assert.deepEqual(
    top.map((row) => row.rank),
    [30, 1, 2, 3, 4],
  );
  assert.equal(top[0].doc, candidates[29]);
  assert.equal(candidates[0].metadata.source, 'doc-0');
  const retrieve = async () => top.map((row) => row.doc);
  const preview = await runRagGraph(question, { retrieve }, signal);
  assert.equal(preview.status, 'preview');
  assert.deepEqual(
    preview.sources.map((s) => s.number),
    [1, 2, 3, 4, 5],
  );
  assert.equal(preview.sources[0].version, candidates[29].metadata.version);
  assert.equal(preview.sources[0].source, 'doc-29');
  const result = await runRagGraph(
    question,
    {
      retrieve,
      generate: async ({ sources }) => {
        assert.deepEqual(sources, preview.sources);
        return '模拟回答。[1]';
      },
    },
    signal,
  );
  assert.equal(result.status, 'answered');
  assert.equal(scorer.mock.callCount(), 1);
});

test('第 13 课 · 空池不评分，少于五个不补齐，超过三十个拒绝执行', async (t) => {
  const scorer = t.mock.fn(async () => [0]);
  assert.deepEqual(await rerank('问题', [], signal, scorer), []);
  await assert.rejects(rerank('问题', [...candidates, candidates[0]], signal, scorer), /30/);
  assert.equal(scorer.mock.callCount(), 0);
  assert.equal((await rerank('问题', candidates.slice(0, 1), signal, scorer)).length, 1);
});

test('第 13 课 · 分数异常、失败或取消都不能回退或接受迟到结果', async (t) => {
  const docs = candidates.slice(0, 2);
  for (const output of [[0], [0, 1, 2], [NaN, 0], [Infinity, 0], ['0', 0], null, { scores: [1, 2] }])
    await assert.rejects(
      rerank('问题', docs, signal, async () => output),
      /分数/,
    );
  const fail = t.mock.fn(async () => {
    throw new Error('推理失败');
  });
  await assert.rejects(rerank('问题', docs, AbortSignal.abort(), fail), { name: 'AbortError' });
  await assert.rejects(rerank('问题', docs, signal, fail), /推理失败/);
  assert.equal(fail.mock.callCount(), 1);
  const controller = new AbortController();
  await assert.rejects(
    rerank('问题', docs, controller.signal, async () => {
      controller.abort();
      return [0, 1];
    }),
    { name: 'AbortError' },
  );
});

test('第 13 课 · CLI 拒绝混用单路检索或真实评审', () => {
  for (const args of [
    ['search', '问题', '--keyword'],
    ['ask', '问题', '--vector'],
    ['compare', '--judge', '--max-calls', '30'],
  ]) {
    const result = spawnSync(
      process.execPath,
      ['--import', './scripts/offline-env.js', 'scripts/rag.js', ...args, '--rerank'],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /只能选一种|只允许检索/);
  }
});
