import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import { evaluateRag } from '../evals/rag.js';
import {
  assessTrials,
  callBudget,
  compareRetrieval,
  retrievalScores,
  scores,
  strategies,
  summarize,
} from '../src/main/ai/rag/compare.ts';
import { ragDataset } from '../src/main/ai/rag/dataset.ts';
import { toDocuments } from '../src/main/ai/rag/documents.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { buildIndex } from '../src/main/ai/rag/store.ts';

beforeEach((t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('评测测试禁止联网');
  });
  t.after(() => assert.equal(network.mock.callCount(), 0));
});

const signal = () => new AbortController().signal;
const unit = (axis) => Array.from({ length: 1024 }, (_, i) => Number(i === axis));
const verdict = { correctness: true, groundedness: true, citationSupport: false, reason: '模拟错引。' };

async function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  // 第一题额外放一份完全相同的正文。BM25 同分时副本在前，向量只命中副本。
  const rows = [{ ...ragDataset[0], source: 'copy.md' }, ...ragDataset];
  const pages = rows.flatMap(({ question, source, phrase }) =>
    toDocuments({ kind: 'txt', source, title: source, text: question + ' ' + phrase }),
  );
  const chunks = splitDocuments(pages);
  const model = {
    fingerprint: 'mock-bge',
    embedDocuments: t.mock.fn(async (texts) => texts.map((_, i) => unit(i))),
    embedQuery: t.mock.fn(async (q) => {
      const i = ragDataset.findIndex(({ question }) => question === q);
      return unit(i === 0 ? 0 : i + 1);
    }),
  };
  await buildIndex(db, chunks, model);
  db.exec('PRAGMA query_only=ON');
  return { db, chunks, model, run: () => compareRetrieval(db, chunks, model, signal()) };
}

test('第 12 课 · 沿用第十一课五题，明确区分目标名次、未命中与非法名次', async () => {
  const previous = await evaluateRag();
  assert.deepEqual(
    previous.results.map((r) => r.question),
    ragDataset.map((e) => e.question),
  );
  assert.equal(new Set(ragDataset.map((e) => e.id)).size, 5);
  assert.deepEqual(retrievalScores(null), { hit_at_1: 0, hit_at_5: 0, rr_at_5: 0 });
  for (const rank of [0, 1.1, 6, NaN, undefined]) assert.throws(() => retrievalScores(rank));
  const stats = summarize([1, 2, 5, null].map((rank) => ({ rank, phraseRank: rank })));
  assert.equal(stats.hit_at_1, 1 / 4);
  assert.equal(stats.hit_at_5, 3 / 4);
  assert.equal(stats.mrr_at_5, (1 + 1 / 2 + 1 / 5) / 4);
});

test('第 12 课 · 同一只读索引跑三路，每题只算一次查询向量，同文异源不计分', async (t) => {
  const { run, model } = await fixture(t);
  const trials = await run();
  assert.equal(trials.length, 15);
  assert.deepEqual(strategies, ['keyword', 'vector', 'hybrid']);
  assert.equal(model.embedDocuments.mock.callCount(), 1);
  assert.deepEqual(
    model.embedQuery.mock.calls.map((call) => call.arguments[0]),
    ragDataset.map((e) => e.question),
  );
  for (const example of ragDataset) {
    const group = trials.filter((row) => row.id === example.id);
    assert.deepEqual(
      group.map((row) => row.strategy),
      strategies,
    );
    assert.deepEqual(
      group.map((row) => row.rank),
      example === ragDataset[0] ? [2, null, 2] : [1, 1, 1],
    );
    for (const row of group) {
      assert.equal(row.phraseRank, 1);
      assert.ok(row.start <= row.end);
      assert.ok(row.hits.length <= 5);
      assert.equal(row.assessment, undefined);
    }
  }
  assert.deepEqual(summarize(trials.filter((r) => r.strategy === 'vector')), {
    hit_at_1: 0.8,
    hit_at_5: 0.8,
    mrr_at_5: 0.8,
    phrase_at_5: 1,
  });
});

test('第 12 课 · 无依据、索引不一致、模型替换、编码失败或取消都不返回部分结果', async (t) => {
  const { db, chunks, model } = await fixture(t);
  await assert.rejects(compareRetrieval(db, chunks.slice(2), model, signal()), /依据/);
  await assert.rejects(compareRetrieval(db, chunks, model, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(model.embedQuery.mock.callCount(), 0);
  await assert.rejects(compareRetrieval(db, chunks.slice(1), model, signal()), /变动|索引/);
  await assert.rejects(
    compareRetrieval(db, chunks, { ...model, fingerprint: 'changed' }, signal()),
    /向量|模型版本/,
  );
  const fail = t.mock.fn(async () => {
    throw new Error('本机编码失败');
  });
  await assert.rejects(compareRetrieval(db, chunks, { ...model, embedQuery: fail }, signal()), /编码失败/);
  assert.equal(fail.mock.callCount(), 1);
});

test('第 12 课 · 纯向量成功后混合检索单独降级，整轮停止', async (t) => {
  const { db, chunks, model } = await fixture(t);
  let first = true;
  const changed = {
    ...model,
    get fingerprint() {
      if (!first) return 'different-model';
      first = false;
      return model.fingerprint;
    },
  };
  await assert.rejects(compareRetrieval(db, chunks, changed, signal()), /混合检索发生降级/);
  assert.equal(model.embedQuery.mock.callCount(), 1);
});

test('第 12 课 · 完整对照通过真实图串行生成与评审，参考答案不进入生成请求', async (t) => {
  const trials = await (await fixture(t)).run();
  const abort = signal();
  const order = [];
  const ports = {
    async generate(input, s) {
      assert.equal(s, abort);
      assert.deepEqual(Object.keys(input).sort(), ['question', 'sources']);
      order.push('generate');
      return '模拟候选回答。[1]';
    },
    async judge(input, s) {
      const trial = trials[Math.floor(order.length / 2)];
      const example = ragDataset.find((e) => e.id === trial.id);
      assert.equal(s, abort);
      assert.deepEqual(input, {
        question: example.question,
        reference: example.reference,
        answer: '模拟候选回答。[1]',
        sources: trial.hits.map((hit, i) => ({ number: i + 1, text: hit.pageContent })),
      });
      order.push('judge');
      return verdict;
    },
  };
  assert.equal(callBudget, 30);
  const { results, answers, judges } = await assessTrials(trials, callBudget, abort, ports);
  assert.deepEqual([answers, judges], [15, 15]);
  assert.deepEqual(
    order,
    trials.flatMap(() => ['generate', 'judge']),
  );
  assert.equal(results.length, 15);
  for (const row of results) {
    assert.equal('hits' in row, false);
    assert.deepEqual(row.assessment, { status: 'answered', answer: '模拟候选回答。[1]', verdict });
    assert.equal(scores(row).citation_support, 0);
  }
});

test('第 12 课 · 无证据、引用无效和拒答均不送审，缺失评分与零分分开统计', async (t) => {
  const trials = await (await fixture(t)).run();
  trials[0] = { ...trials[0], hits: [], rank: null, phraseRank: null };
  const replies = ['错引。[99]', '证据不足'];
  const ports = {
    generate: t.mock.fn(async () => replies.shift() ?? '模拟回答。[1]'),
    judge: t.mock.fn(async () => verdict),
  };
  const { results, answers, judges } = await assessTrials(trials, callBudget, signal(), ports);
  assert.deepEqual([answers, judges], [14, 12]);
  assert.equal(ports.generate.mock.callCount(), 14);
  assert.equal(ports.judge.mock.callCount(), 12);
  assert.deepEqual(
    results.slice(0, 3).map((row) => row.assessment.status),
    ['insufficient', 'invalid', 'insufficient'],
  );
  for (const row of results.slice(0, 3)) {
    assert.equal('correctness' in scores(row), false);
    assert.equal('answer' in row.assessment, false);
  }
  const stats = summarize(results);
  assert.equal(stats.answered, 12 / 15);
  assert.equal(stats.correctness, 1);
  assert.equal(stats.citation_support, 0);
});

test('第 12 课 · 缺预算、残缺对照、取消或评审失败时不越过预算也不重试', async (t) => {
  const trials = await (await fixture(t)).run();
  const ports = {
    generate: t.mock.fn(async () => '模拟候选回答。[1]'),
    judge: t.mock.fn(async () => {
      throw new Error('模拟评审失败');
    }),
  };
  await assert.rejects(assessTrials(trials, callBudget - 1, signal(), ports));
  await assert.rejects(assessTrials(trials.slice(1), callBudget, signal(), ports));
  await assert.rejects(assessTrials([trials[1], ...trials.slice(1)], callBudget, signal(), ports), /重复/);
  await assert.rejects(assessTrials(trials, callBudget, AbortSignal.abort(), ports), { name: 'AbortError' });
  assert.equal(ports.generate.mock.callCount(), 0);
  const controller = new AbortController();
  await assert.rejects(
    assessTrials(trials, callBudget, controller.signal, {
      ...ports,
      generate: async () => {
        controller.abort();
        return '迟到的候选回答。[1]';
      },
    }),
    { name: 'AbortError' },
  );
  assert.equal(ports.judge.mock.callCount(), 0);
  await assert.rejects(assessTrials(trials, callBudget, signal(), ports), /模拟评审失败/);
  assert.equal(ports.generate.mock.callCount(), 1);
  assert.equal(ports.judge.mock.callCount(), 1);
});

test('第 13 课 · 五题各编码一次、共用一次召回，重排只改顺序，禁止混入生成', async (t) => {
  const { db, chunks, model } = await fixture(t);
  const abort = signal();
  const score = t.mock.fn(async (_question, texts) => texts.map((_, i) => i));
  const trials = await compareRetrieval(db, chunks, model, abort, score);
  assert.equal(trials.length, 10);
  assert.equal(model.embedQuery.mock.callCount(), 5);
  assert.equal(score.mock.callCount(), 5);
  for (const [index, example] of ragDataset.entries()) {
    const [before, after] = trials.filter((row) => row.id === example.id);
    assert.equal(before.strategy, 'rrf30');
    assert.equal(after.strategy, 'reranked');
    assert.equal(before.start, after.start);
    assert.ok(after.end >= before.end);
    assert.deepEqual(before.pool, after.pool);
    const [question, texts] = score.mock.calls[index].arguments;
    assert.equal(question, example.question);
    assert.equal(texts.length, before.pool.size);
    assert.deepEqual(
      before.hits.map((hit) => hit.pageContent),
      texts.slice(0, 5),
    );
    assert.deepEqual(
      after.hits.map((hit) => hit.pageContent),
      [...texts].reverse().slice(0, 5),
    );
  }
  const generate = t.mock.fn();
  await assert.rejects(assessTrials(trials, callBudget, abort, { generate, judge: generate }), /不完整/);
  assert.equal(generate.mock.callCount(), 0);
});
