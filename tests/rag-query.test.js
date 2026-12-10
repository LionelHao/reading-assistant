import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import { compareQueries, queryStrategies } from '../src/main/ai/rag/compare.ts';
import { ragDataset } from '../src/main/ai/rag/dataset.ts';
import { toDocuments } from '../src/main/ai/rag/documents.ts';
import { runRagGraph } from '../src/main/ai/rag/graph.ts';
import { expansionMessages, runQueryGraph } from '../src/main/ai/rag/query-graph.ts';
import { mockExpansion } from '../src/main/ai/rag/query-fixtures.ts';
import { queryRetrieval } from '../src/main/ai/rag/query-retrieval.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { buildIndex } from '../src/main/ai/rag/store.ts';

beforeEach((t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('禁止联网');
  });
  t.after(() => assert.equal(network.mock.callCount(), 0));
});
const signal = new AbortController().signal;
const plan = { rewrite: '同义查询', alternative: '另一问法', hypothetical: '虚构片段不能成为事实依据' };
const question = '手机上怎么看我电脑里的书？';
const chunks = splitDocuments(toDocuments({ kind: 'txt', source: 'local', title: '标题', text: '真实证据' }));

test('第 14 课 · 条件边使精确标识符直查，普通问句只进入一次扩展节点', async (t) => {
  const retrieve = t.mock.fn(async () => chunks);
  const expand = t.mock.fn(async () => plan);
  const direct = await runQueryGraph('如何配置 SOME_FLAG？', 'auto', retrieve, signal, expand);
  assert.deepEqual(direct.steps, ['decide', 'original']);
  assert.equal(direct.queries, 1);
  assert.equal(expand.mock.callCount(), 0);
  const result = await runQueryGraph(question, 'auto', retrieve, signal, expand);
  assert.deepEqual(result.steps, ['decide', 'expand', 'multi']);
  assert.equal(result.queries, 3);
  assert.equal(expand.mock.callCount(), 1);
  assert.deepEqual(expand.mock.calls[0].arguments, [expansionMessages(question), signal]);
  assert.match(expansionMessages(question)[0].content, /hypothetical/);
  assert.deepEqual(JSON.parse(expansionMessages(question)[1].content), { question });
  assert.deepEqual(
    retrieve.mock.calls.map((c) => c.arguments[0]),
    ['如何配置 SOME_FLAG？', question, plan.rewrite, plan.alternative],
  );
  assert.deepEqual(result.hits, chunks);
});

test('第 14 课 · 改写只改变检索，HyDE 仅改变向量输入，问答图仍拿到原问和真实证据', async (t) => {
  for (const mode of ['rewrite', 'hyde']) {
    const search = t.mock.fn(async () => chunks);
    const result = await runRagGraph(
      question,
      {
        retrieve: async (q, s) => (await runQueryGraph(q, mode, search, s, async () => plan)).hits,
        generate: async (input) => {
          assert.equal(input.question, question);
          assert.deepEqual(
            input.sources.map((s) => s.text),
            ['真实证据'],
          );
          return '模拟回答。[1]';
        },
      },
      signal,
    );
    assert.deepEqual(
      search.mock.calls[0].arguments,
      mode === 'hyde' ? [question, plan.hypothetical] : [plan.rewrite, undefined],
    );
    assert.equal(result.status, 'answered');
    assert.doesNotMatch(JSON.stringify(result), /虚构片段|同义查询/);
  }
});

test('第 14 课 · 无模拟样本时自动路由标记直查，强制扩展、字段越权或取消均拒绝不完整结果', async (t) => {
  const retrieve = t.mock.fn(async () => []);
  const result = await runQueryGraph('没有样本', 'auto', retrieve, signal);
  assert.deepEqual(result.steps, ['decide', 'no_fixture', 'original']);
  await assert.rejects(runQueryGraph('没有样本', 'hyde', retrieve, signal), /模拟扩展/);
  for (const bad of [
    null,
    {},
    { ...plan, source: 'other.md' },
    { ...plan, alternative: ' ' },
    { ...plan, hypothetical: 'a'.repeat(1001) },
  ])
    await assert.rejects(
      runQueryGraph(question, 'multi', retrieve, signal, async () => bad),
      /模拟扩展/,
    );
  const controller = new AbortController();
  await assert.rejects(
    runQueryGraph(question, 'multi', retrieve, controller.signal, async () => {
      controller.abort();
      return plan;
    }),
    { name: 'AbortError' },
  );
  assert.equal(retrieve.mock.callCount(), 1);
});

test('第 14 课 · 五组模拟扩展不带新答案和来源，精确标识符仍在', () => {
  for (const { question, source, reference, phrase } of ragDataset) {
    const fixture = mockExpansion(question);
    assert.ok(fixture);
    for (const text of Object.values(fixture)) {
      assert.ok(!text.includes(source) && !text.includes(reference));
      if (!question.includes(phrase)) assert.ok(!text.includes(phrase));
      for (const identifier of question.match(/[a-zA-Z]+_[a-zA-Z_]+/g) ?? [])
        assert.ok(text.includes(identifier));
    }
  }
});

test('第 14 课 · 同一 SQLite 快照跑 25 行，计数与真实检索次数一致，全部分支复用来源边界', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const docs = splitDocuments(
    ragDataset.flatMap(({ source, phrase }) =>
      toDocuments({ kind: 'txt', source, title: source, text: phrase }),
    ),
  );
  const axis = [1, ...Array(1023).fill(0)];
  const model = {
    fingerprint: 'unit',
    embedDocuments: async (texts) => texts.map(() => axis),
    embedQuery: t.mock.fn(async () => axis),
  };
  await buildIndex(db, docs, model);
  db.exec('PRAGMA query_only=ON; BEGIN');
  const rows = await compareQueries(db, docs, model, signal);
  assert.equal(rows.length, 25);
  assert.equal(model.embedQuery.mock.callCount(), 41);
  assert.deepEqual(
    queryStrategies.map((strategy) =>
      rows.filter((row) => row.strategy === strategy).reduce((sum, row) => sum + row.queries, 0),
    ),
    [5, 5, 15, 5, 11],
  );
  assert.ok(
    rows.every((row) => row.assessment === undefined && row.pool.size === 5 && row.rank === row.pool.rank),
  );
  const scoped = queryRetrieval(db, docs, model, signal, docs[0].metadata.source);
  for (const mode of queryStrategies) {
    const { hits } = await scoped(ragDataset[0].question, mode);
    assert.deepEqual(hits, [docs[0]]);
  }
  await assert.rejects(compareQueries(db, docs, model, AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(compareQueries(db, docs.slice(1), model, signal), /依据/);
});

test('第 14 课 · CLI 禁止混入生成、Judge、普通追踪或对照组重排', () => {
  for (const args of [
    ['compare', '--queries', '--judge', '--max-calls', '30'],
    ['compare', '--queries', '--rerank'],
    ['graph', question, '--query', 'auto', '--trace'],
    ['ask', question, '--query', 'multi', '--generate'],
    ['search', question, '--query', 'hyde', '--keyword'],
  ]) {
    const result = spawnSync(
      process.execPath,
      ['--import', './scripts/offline-env.js', 'scripts/rag.js', ...args],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--quer/);
  }
});
