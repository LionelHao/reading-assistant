import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { datasetName, experimentPublisher } from '../src/main/ai/observability/rag-experiments.ts';
import { ragDataset } from '../src/main/ai/rag/dataset.ts';
import { queryStrategies, strategies } from '../src/main/ai/rag/compare.ts';

const signal = new AbortController().signal;
function fixture(t) {
  const previous = process.env;
  process.env = { ...previous, LANGSMITH_API_KEY: 'synthetic-credential', READING_LANGSMITH_MODE: 'off' };
  t.after(() => {
    process.env = previous;
  });
  const datasetId = randomUUID();
  const bodies = [];
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.smith.langchain.com/api/v1/datasets/upload-experiment');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-api-key'], 'synthetic-credential');
    assert.equal(options.method, 'POST');
    assert.doesNotMatch(
      options.body,
      /synthetic-credential|私人|README\.md|page_content|\.env|verdict|authorization/i,
    );
    const body = JSON.parse(options.body);
    bodies.push(body);
    return Response.json({
      dataset: { name: datasetName, id: datasetId },
      experiment: { name: body.experiment_name, id: randomUUID(), reference_dataset_id: datasetId },
    });
  });
  const rows = strategies.flatMap((strategy) =>
    ragDataset.map(({ id }, i) => ({
      id,
      strategy,
      rank: i ? i : null,
      phraseRank: i || 2,
      start: 1700000000000 + i * 100,
      end: 1700000000001 + i * 100,
      hits: [{ page_content: '私人正文' }],
      answer: '私人候选',
      extra: 'synthetic-credential',
    })),
  );
  return { rows, request, bodies };
}

test('第 12 课 · 真实发布序列化只有固定五题与参考答案、排名、评分和实验标识', async (t) => {
  const { rows, bodies } = fixture(t);
  const onPublished = t.mock.fn();
  const publish = experimentPublisher('full');
  await publish(rows, signal, onPublished);
  assert.equal(onPublished.mock.callCount(), 3);
  assert.equal(bodies.length, 3);
  const ids = bodies[0].results.map((row) => row.row_id);
  assert.equal(new Set(ids).size, 5);
  assert.equal(new Set(bodies.map((b) => b.experiment_name)).size, 3);
  for (const body of bodies) {
    assert.equal(body.dataset_name, datasetName);
    assert.match(body.experiment_name, /^(bm25|bge-m3|hybrid-rrf)-retrieval-/);
    assert.deepEqual(
      body.results.map((row) => row.row_id),
      ids,
    );
    for (const [i, row] of body.results.entries()) {
      assert.deepEqual(row.inputs, { question: ragDataset[i].question });
      assert.deepEqual(row.expected_outputs, { answer: ragDataset[i].reference });
      assert.deepEqual(row.actual_outputs, { rank: i ? i : null, phrase_rank: i || 2 });
      assert.deepEqual(
        row.evaluation_scores.map((f) => f.key),
        ['hit_at_1', 'hit_at_5', 'rr_at_5', 'phrase_at_5'],
      );
    }
    assert.equal(body.summary_experiment_scores.find((s) => s.key === 'hit_at_5').score, 0.8);
    assert.equal(body.results[3].evaluation_scores.find((s) => s.key === 'rr_at_5').score, 0.3333);
    assert.equal(body.summary_experiment_scores.find((s) => s.key === 'mrr_at_5').score, 0.4167);
  }
  await publish(rows, signal, onPublished);
  assert.deepEqual(
    bodies[3].results.map((row) => row.row_id),
    ids,
  );
  assert.notEqual(bodies[0].experiment_name, bodies[3].experiment_name);
});

test('第 12 课 · 评分只发送数值，拒答不虚构 Judge 结果', async (t) => {
  const { rows, bodies } = fixture(t);
  for (const row of rows)
    row.assessment = row.rank
      ? {
          status: 'answered',
          answer: '私人候选',
          verdict: { correctness: true, groundedness: true, citationSupport: false, reason: '私人评语' },
        }
      : { status: 'invalid' };
  await experimentPublisher('full')(rows, signal, () => {});
  const scores = bodies[0].results.map((row) =>
    Object.fromEntries(row.evaluation_scores.map((s) => [s.key, s.score])),
  );
  assert.equal(scores[0].answered, 0);
  assert.equal(scores[0].correctness, undefined);
  assert.equal(scores[1].citation_support, 0);
  assert.equal(scores[1].groundedness, 1);
});

test('第 12 课 · 关闭模式、无密钥、缺题、重复、越界、取消和凭据冲突均阻止上传', async (t) => {
  const { rows, request } = fixture(t);
  for (const mode of ['metrics', 'off', 'FULL', undefined])
    assert.throws(() => experimentPublisher(mode), /full/);
  const publish = experimentPublisher('full');
  for (const invalid of [
    rows.slice(1),
    [rows[1], ...rows.slice(1)],
    [...rows.slice(0, -1), { ...rows.at(-1), rank: 6 }],
  ]) {
    await assert.rejects(
      publish(invalid, signal, () => {}),
      /名次|不完整/,
    );
  }
  await assert.rejects(
    publish(rows, AbortSignal.abort(), () => {}),
    { name: 'AbortError' },
  );
  process.env.LANGSMITH_API_KEY = '512 MiB';
  await assert.rejects(
    experimentPublisher('full')(rows, signal, () => {}),
    /凭据检查/,
  );
  delete process.env.LANGSMITH_API_KEY;
  assert.throws(() => experimentPublisher('full'), /密钥/);
  assert.equal(request.mock.callCount(), 0);
});

test('第 12 课 · 部分提交后遇到拒绝或未知回执即停止，不泄露响应内容，不重发', async (t) => {
  const { rows, request } = fixture(t);
  const onPublished = t.mock.fn();
  const publish = experimentPublisher('full');
  request.mock.mockImplementationOnce(async () => new Response('私人报错', { status: 403 }), 1);
  await assert.rejects(
    publish(rows, signal, onPublished),
    (error) => /HTTP 403/.test(error.message) && !error.message.includes('私人'),
  );
  assert.equal(request.mock.callCount(), 2);
  assert.equal(onPublished.mock.callCount(), 1);
  request.mock.mockImplementationOnce(async () => Response.json({ experiment: { name: '私人' } }));
  await assert.rejects(publish(rows, signal, onPublished), /未能确认实验/);
  assert.equal(request.mock.callCount(), 3);
});

test('第 12 课 · CLI 在读取任何凭据前拒绝无预算评审与未知参数', () => {
  for (const args of [
    ['--judge'],
    ['--max-calls', '30'],
    ['--judge', '--max-calls', '31'],
    ['--generate'],
    ['--trace'],
  ]) {
    const result = spawnSync(
      process.execPath,
      ['--import', './scripts/offline-env.js', 'scripts/rag.js', 'compare', ...args],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--max-calls|Unknown option/);
  }
});

test('第 13 课 · 同一数据集按题配对，仅上传候选数、名次和检索指标，不发原文或原始分数', async (t) => {
  const { rows, bodies, request } = fixture(t);
  const paired = rows.slice(0, 5).flatMap((row) => {
    const pool = { size: 30, rank: row.rank ?? 7, raw: '私人分数' };
    return [
      { ...row, pool, strategy: 'rrf30' },
      { ...row, pool, strategy: 'reranked', rank: 1, phraseRank: 1 },
    ];
  });
  const publish = experimentPublisher('full', true);
  for (const invalid of [
    paired.slice(1),
    paired.map((r) => ({ ...r, assessment: { status: 'invalid' } })),
    paired.map((r, i) => (i ? r : { ...r, pool: { size: 29, rank: 7 } })),
    paired.map((r) => ({ ...r, pool: { size: 31, rank: 7 } })),
  ])
    await assert.rejects(publish(invalid, signal, () => {}));
  assert.equal(request.mock.callCount(), 0);
  await publish(paired, signal, () => {});
  assert.equal(bodies.length, 2);
  assert.match(bodies[0].experiment_name, /^rrf30-retrieval-/);
  assert.match(bodies[1].experiment_name, /^rrf30-bge-reranker-v2-m3-retrieval-/);
  await experimentPublisher('full')(rows, signal, () => {});
  for (const body of bodies.slice(0, 2)) {
    assert.equal(body.dataset_name, bodies[2].dataset_name);
    assert.deepEqual(
      body.results.map((r) => r.row_id),
      bodies[2].results.map((r) => r.row_id),
    );
    assert.equal(body.summary_experiment_scores.find((f) => f.key === 'hit_at_30').score, 1);
    assert.deepEqual(Object.keys(body.results[0].actual_outputs).sort(), [
      'candidate_count',
      'candidate_rank',
      'phrase_rank',
      'rank',
    ]);
  }
  assert.equal(bodies[0].results[0].actual_outputs.rank, null);
  assert.equal(bodies[1].results[0].actual_outputs.rank, 1);
});

test('第 14 课 · 五组实验沿用原题与行 ID，只发布检索次数和排名等数值，拒绝混入评审', async (t) => {
  const { rows, bodies, request } = fixture(t);
  const matrix = queryStrategies.flatMap((strategy) =>
    rows.slice(0, ragDataset.length).map((row, i) => ({
      ...row,
      strategy,
      queries: strategy === 'multi' || (strategy === 'auto' && !ragDataset[i].question.includes('_')) ? 3 : 1,
      pool: { size: 30, rank: row.rank ?? 6, texts: ['私人文档'] },
      rewrite: '私人改写',
      variants: ['私人查询'],
      hypothetical: '私人假设段落',
    })),
  );
  for (const mode of ['metrics', 'off', undefined]) {
    assert.throws(() => experimentPublisher(mode, 'queries'), /full/);
  }
  const publish = experimentPublisher('full', 'queries');
  const last = matrix.at(-1);
  for (const invalid of [
    matrix.slice(1),
    [...matrix.slice(0, -1), matrix[0]],
    matrix.map((row) => ({ ...row, assessment: { status: 'invalid' } })),
    ...[0, 4, 2.5, undefined, '私人改写'].map((queries) => [...matrix.slice(0, -1), { ...last, queries }]),
  ])
    await assert.rejects(publish(invalid, signal, () => {}));
  assert.equal(request.mock.callCount(), 0);
  await publish(matrix, signal, () => {});
  assert.equal(bodies.length, 5);
  await experimentPublisher('full')(rows, signal, () => {});
  const originalIds = bodies[5].results.map((row) => row.row_id);
  const batch = bodies[0].experiment_name.split('-').at(-1);
  for (const [index, strategy] of queryStrategies.entries()) {
    const body = bodies[index];
    const label = strategy === 'original' ? 'q14-original' : 'q14-mock-' + strategy;
    assert.equal(body.experiment_name, label + '-retrieval-' + batch);
    assert.equal(body.dataset_name, bodies[5].dataset_name);
    assert.deepEqual(
      body.results.map((row) => row.row_id),
      originalIds,
    );
    for (const [i, row] of body.results.entries()) {
      const source = matrix.find((r) => r.strategy === strategy && r.id === ragDataset[i].id);
      assert.deepEqual(row.inputs, { question: ragDataset[i].question });
      assert.deepEqual(row.expected_outputs, { answer: ragDataset[i].reference });
      assert.deepEqual(row.actual_outputs, {
        rank: source.rank,
        phrase_rank: source.phraseRank,
        candidate_count: source.pool.size,
        candidate_rank: source.pool.rank,
        query_count: source.queries,
      });
    }
  }
});

test('第 15 课 · 原问和纠错复用行 ID，拒答保留在分母中，不上传模拟自检、用量或草稿', async (t) => {
  const { rows, bodies, request } = fixture(t);
  const matrix = rows.slice(0, ragDataset.length).flatMap((row, i) => {
    const empty = i === 1;
    const common = {
      ...row,
      rank: empty ? null : row.rank,
      phraseRank: empty ? null : row.phraseRank,
      pool: { size: empty ? 0 : 30, rank: empty ? null : (row.rank ?? 6) },
      rewrite: '私人改写',
      draft: '私人草稿',
      reflection: { relevant: true, grounded: false, citationSupport: false },
      tokenUsage: 987654,
    };
    return [
      { ...common, strategy: 'baseline', queries: 1 },
      {
        ...common,
        strategy: 'corrected',
        queries: empty ? 3 : i ? 1 : 2,
        ...(i === 0 ? { rank: 2, pool: { size: 30, rank: 2 } } : {}),
      },
    ];
  });
  const publish = experimentPublisher('full', 'corrective');
  for (const invalid of [
    matrix.slice(1),
    [matrix[1], ...matrix.slice(1)],
    matrix.map((row) => ({ ...row, assessment: { status: 'insufficient' } })),
    [{ ...matrix[0], queries: 2 }, ...matrix.slice(1)],
    [{ ...matrix[0], rank: 1 }, ...matrix.slice(1)],
    ...[0, 4, 1.5, undefined, '私人草稿'].map((queries) => [
      matrix[0],
      { ...matrix[1], queries },
      ...matrix.slice(2),
    ]),
  ])
    await assert.rejects(publish(invalid, signal, () => {}));
  assert.equal(request.mock.callCount(), 0);
  await publish(matrix, signal, () => {});
  assert.equal(bodies.length, 2);
  await experimentPublisher('full')(rows, signal, () => {});
  const ids = bodies[2].results.map((r) => r.row_id);
  const batch = bodies[0].experiment_name.split('-').at(-1);
  for (const [i, label] of ['q15-original', 'q15-corrective-mock-rewrite'].entries()) {
    const body = bodies[i];
    assert.equal(body.dataset_name, datasetName);
    assert.equal(body.experiment_name, label + '-retrieval-' + batch);
    assert.deepEqual(
      body.results.map((r) => r.row_id),
      ids,
    );
    assert.doesNotMatch(JSON.stringify(body), /tokenUsage|reflection|draft|citationSupport/);
    assert.equal(body.summary_experiment_scores.find((s) => s.key === 'hit_at_5').score, i ? 0.8 : 0.6);
    for (const [j, result] of body.results.entries()) {
      const expected = matrix[2 * j + i];
      assert.deepEqual(result.inputs, { question: ragDataset[j].question });
      assert.deepEqual(result.expected_outputs, { answer: ragDataset[j].reference });
      assert.deepEqual(result.actual_outputs, {
        rank: expected.rank,
        phrase_rank: expected.phraseRank,
        candidate_count: expected.pool.size,
        candidate_rank: expected.pool.rank,
        query_count: expected.queries,
      });
      assert.deepEqual(
        result.evaluation_scores.map((s) => s.key),
        ['hit_at_1', 'hit_at_5', 'rr_at_5', 'phrase_at_5', 'hit_at_30'],
      );
    }
  }
});
