import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { getEventListeners } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cosine, fuseLists, fuseRanks, rankVectors } from '../src/main/ai/rag/hybrid.ts';
import { localReranker, scorePassages } from '../src/main/ai/rag/rerank.ts';

test('归一化向量可混用普通数组和 Float32，尺寸和无效数值不能参与排名', () => {
  assert.equal(cosine([0.6, 0.8], new Float32Array([0, -1])), -0.8);
  assert.equal(cosine(new Float32Array([1, 0]), [0, 1]), 0);
  for (const other of [[], [1], [0, NaN], [0, Infinity]]) assert.throws(() => cosine([1, 0], other), /向量/);
  assert.throws(() => cosine([], []), /尺寸/);
});

test('书架与教学分别保留阈值、深度、同分原序，排序不修改输入', () => {
  const hits = [0.37, 0.38, 0.45, Infinity, NaN, 0.45, 0.8].map((score, id) => ({ id, score }));
  const before = structuredClone(hits);
  const ids = (threshold, depth) => rankVectors(hits, threshold, depth).map((hit) => hit.id);
  assert.deepEqual(ids(0.38, 30), [6, 2, 5, 1]);
  assert.deepEqual(ids(0.45, 15), [6, 2, 5]);
  assert.deepEqual(ids(0.38, 2), [6, 2]);
  assert.deepEqual(ids(0.38, 0), []);
  assert.deepEqual(hits, before);
  assert.throws(() => rankVectors(hits, NaN, 30), RangeError);
  assert.throws(() => rankVectors(hits, 0.38, -1), RangeError);
});

test('RRF 只使用顺序，双路同分词项优先，保留一基排名和数字或字符串 ID', () => {
  for (const [k, a, b, common] of [
    [34, 0, 2, 7],
    [60, 'a', 'b', 'c'],
  ]) {
    const lexical = [
      { id: a, score: -9 },
      { id: common, score: -1 },
    ];
    const dense = [
      { id: b, score: 1 },
      { id: common, score: 0.5 },
    ];
    assert.deepEqual(fuseRanks(lexical, dense, k), [
      { id: common, lexicalRank: 2, vectorRank: 2, score: 2 / (k + 2) },
      { id: a, lexicalRank: 1, score: 1 / (k + 1) },
      { id: b, vectorRank: 1, score: 1 / (k + 1) },
    ]);
    assert.equal(fuseRanks([], dense, k)[0].vectorRank, 1);
    assert.equal(fuseRanks(lexical, [], k)[0].lexicalRank, 1);
  }
  assert.deepEqual(fuseRanks([], [], 34), []);
  assert.throws(() => fuseRanks([], [], -1), RangeError);
});

test('同一检索路的重复 ID 只投一次票，不挤占下一名；多问独立投票', () => {
  const ids = ['A', 'A', 'B'];
  const lexical = ids.map((id) => ({ id, score: 1 }));
  assert.deepEqual(fuseRanks(lexical, [], 60), [
    { id: 'A', lexicalRank: 1, score: 1 / 61 },
    { id: 'B', lexicalRank: 2, score: 1 / 62 },
  ]);
  assert.deepEqual(
    fuseLists([ids, ['B'], ['C', 'B']], 60).map(({ id }) => id),
    ['B', 'A', 'C'],
  );
});

test('通用评分器保留原顺序，空池不调用，超限和无效结果严格拒绝', async (t) => {
  const signal = new AbortController().signal;
  const score = t.mock.fn(async () => [-3, 2, 1]);
  const passages = ['甲', '乙', '丙'];
  assert.deepEqual(await scorePassages('问题', passages, signal, score), [-3, 2, 1]);
  assert.deepEqual(score.mock.calls[0].arguments, ['问题', passages, signal]);
  assert.deepEqual(await scorePassages('问题', [], signal, score), []);
  await assert.rejects(scorePassages('问题', Array(31).fill('段落'), signal, score), /30/);
  await assert.rejects(scorePassages('问题', ['  '], signal, score), /无效/);
  assert.equal(score.mock.callCount(), 1);
  for (const bad of [null, [1], ['1', 2, 3], [1, NaN, 2], [1, 0, Infinity]]) {
    await assert.rejects(
      scorePassages('问题', passages, signal, async () => bad),
      /分数/,
    );
  }
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('不响应取消的评分器也不能阻塞退出或提交迟到结果', { timeout: 2000 }, async () => {
  for (const name of ['TimeoutError', 'AbortError']) {
    const controller = new AbortController();
    const reason = new DOMException('synthetic', name);
    const pending = scorePassages('问题', ['片段'], controller.signal, () => {
      queueMicrotask(() => controller.abort(reason));
      return new Promise(() => {});
    });
    await assert.rejects(pending, (error) => error === reason);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
});

test('本地评分器使用仓库绝对路径和离线白名单环境，子进程故障不暴露原文或路径', async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const marker = 'synthetic_marker';
  let request;
  let fail = false;
  const mock = t.mock.method(childProcess, 'execFile', (command, args, options, callback) => ({
    stdin: {
      on() {},
      end(data) {
        request = { command, args, options, data };
        if (fail) callback(new Error(marker + root));
        else callback(null, '[0.3]');
      },
    },
  }));
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await scorePassages(marker, [marker], signal, localReranker), [0.3]);
  assert.equal(request.command, join(root, '.reading-rag/reranker/.venv/bin/python'));
  assert.ok(isAbsolute(request.args[1]));
  assert.deepEqual(request.args, ['-I', join(root, 'scripts/reranker.py')]);
  assert.equal(request.options.cwd, join(root, '.').replace(/\/$/u, ''));
  assert.deepEqual(request.options.env, {
    HF_HUB_OFFLINE: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    TOKENIZERS_PARALLELISM: 'false',
    LANG: 'en_US.UTF-8',
  });
  assert.deepEqual(JSON.parse(request.data), { question: marker, passages: [marker] });
  fail = true;
  await assert.rejects(
    scorePassages(marker, [marker], signal, localReranker),
    (e) => e.message.includes('BGE') && !e.message.includes(marker) && !e.message.includes(root),
  );
});
