import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createShelfSearch } from '../src/main/shelf-search.js';
import { createDiscussionTelemetry } from '../src/main/discussion-telemetry.ts';
import { currentDocument, searchBook } from '../src/main/ai/retrievers/reading.ts';
import { flushMetrics } from '../src/main/ai/observability/metrics.ts';

const question = 'alpha 查询';
const pages = ['alpha alpha alpha PRIVATE_DROP', 'alpha second', '相近的语义 target'];
const items = [
  { id: 'origin', kind: 'txt', title: '样本' },
  { id: 'foreign', kind: 'txt', title: '外部' },
];
const vector = [1, ...Array(1023).fill(0)];

async function fixture(t, mode, scorer, timeoutMs) {
  const dir = await mkdtemp(join(tmpdir(), 'reading-shelf-pipeline-'));
  const original = process.env;
  process.env = { ...original, LANGSMITH_API_KEY: 'synthetic-trace-key', READING_LANGSMITH_MODE: mode };
  const batches = [];
  let failEmbedding = false;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) === 'http://127.0.0.1:11434/api/tags') {
      return Response.json({ models: [{ name: 'bge-m3:latest', digest: 'fixture' }] });
    }
    if (String(url) === 'http://127.0.0.1:11434/api/embed') {
      if (failEmbedding) throw new Error('PRIVATE_EMBED');
      const { input } = JSON.parse(init.body);
      return Response.json({ embeddings: input.map(() => vector) });
    }
    assert.match(String(url), /^https:\/\/api\.smith\.langchain\.com\//);
    batches.push(JSON.parse(Buffer.from(init.body).toString('utf8')).post);
    return new Response('{}');
  });
  const library = {
    list: async () => ({ items }),
    text: async (id) => ({ body: { pages: id === 'origin' ? pages : ['alpha PRIVATE_FOREIGN'] } }),
  };
  const shelf = createShelfSearch(join(dir, 'shelf.sqlite3'), library, {
    reranker: scorer,
    rerankTimeoutMs: timeoutMs,
  });
  t.after(async () => {
    shelf.close();
    await flushMetrics();
    process.env = original;
    await rm(dir, { recursive: true, force: true });
  });
  await shelf.refresh();
  await shelf.whenIdle();
  assert.equal(shelf.status().indexed, 4);
  const telemetry = createDiscussionTelemetry(join(dir, 'spans.jsonl'));
  const run = {
    tracing: telemetry.start(false),
    shelf,
    item: items[0],
    signal: new AbortController().signal,
    turn: { question },
    useChapterNotes: false,
  };
  return {
    run,
    library,
    failEmbedding() {
      failEmbedding = true;
    },
    async finish() {
      await run.tracing.end('complete');
      await flushMetrics();
      assert.doesNotMatch(JSON.stringify(await telemetry.read()), /PRIVATE_|alpha|target/);
      return batches.flat();
    },
  };
}

for (const mode of ['off', 'metrics', 'full']) {
  test('desktop hybrid ranking, evidence scope and LangSmith wire projection in ' + mode, async (t) => {
    const calls = [];
    const { run, finish } = await fixture(t, mode, async (q, texts) => {
      calls.push({ q, texts });
      return texts.map((text) => (text.includes('target') ? 3 : text.includes('second') ? 2 : 1));
    });
    const result = await currentDocument(run);
    assert.deepEqual(
      result.map((d) => d.page),
      [3, 2],
    );
    assert.deepEqual(
      result.map((d) => d.document),
      ['origin', 'origin'],
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].q, question);
    assert.equal(calls[0].texts.length, 3);
    assert.doesNotMatch(JSON.stringify(calls), /FOREIGN/);
    const runs = await finish();
    if (mode === 'off') return assert.deepEqual(runs, []);
    const parent = runs.find((r) => r.name === 'reading.retrieval');
    const children = runs.filter((r) => r.parent_run_id === parent.id);
    assert.deepEqual(
      children.map((r) => r.name),
      ['embedding', 'bm25', 'vector', 'fusion', 'rerank', 'selection'].map((k) => 'reading.retrieval.' + k),
    );
    for (const child of children) {
      assert.equal(child.trace_id, parent.trace_id);
      assert.ok(child.end_time >= child.start_time);
      assert.equal(child.extra.metadata.retrievalState ?? 'ok', 'ok');
    }
    assert.doesNotMatch(JSON.stringify(runs), /PRIVATE_|synthetic-trace-key/);
    if (mode === 'metrics') {
      assert.doesNotMatch(
        JSON.stringify(runs),
        /alpha|target|lexicalRank|vectorRank|decisions|inputRank|"score"/,
      );
      for (const run of runs) {
        assert.deepEqual(run.inputs, {});
        assert.deepEqual(run.outputs, {});
      }
      return;
    }
    assert.equal(parent.inputs.query, question);
    assert.equal(parent.outputs.documents[0].page_content, pages[2]);
    const [embedding, lexical, dense, fused, rescored, selected] = children.map((c) => c.outputs);
    assert.equal(embedding.vectorCount, 1);
    assert.equal(lexical.candidates.length, 2);
    assert.ok(lexical.candidates[0].score < 0);
    assert.equal(dense.candidates.length, 3);
    assert.equal(dense.candidates[0].score, 1);
    assert.equal(
      fused.candidates[0].score,
      1 / (34 + fused.candidates[0].lexicalRank) + 1 / (34 + fused.candidates[0].vectorRank),
    );
    assert.equal(rescored.candidates[0].score, 3);
    assert.equal(rescored.candidates[0].inputRank, 3);
    assert.equal(rescored.candidates[0].id, selected.decisions.find((d) => d.rank === 1).id);
    assert.equal(selected.decisions.filter((d) => d.reason === 'limit').length, 1);
    assert.doesNotMatch(JSON.stringify(children), /alpha|PRIVATE_|target|page_content|origin/);
  });
}

test('query embedding failure and invalid reranking scores preserve the scoped lexical order', async (t) => {
  const { run, finish, failEmbedding } = await fixture(t, 'full', async () => [NaN]);
  failEmbedding();
  const lexical = await run.shelf.search(question, { only: 'origin', semantic: false });
  const hits = await currentDocument(run);
  assert.deepEqual(
    hits.map((h) => h.page),
    lexical.map((h) => h.page),
  );
  assert.equal(hits.length, 2);
  const runs = await finish();
  assert.doesNotMatch(JSON.stringify(runs), /PRIVATE_EMBED/);
  const state = (key) =>
    runs.find((r) => r.name === 'reading.retrieval.' + key).extra.metadata.retrievalState;
  assert.equal(state('embedding'), 'fallback');
  assert.equal(state('vector'), 'skipped');
  assert.equal(state('rerank'), 'fallback');
});

test('book groups share a reranking deadline and preserve fusion on timeout', async (t) => {
  const { run, finish } = await fixture(
    t,
    'full',
    async () => {
      await delay(65);
      return [0, 0, 4];
    },
    10,
  );
  const groups = await searchBook(run, [{ query: question }, { query: 'alpha' }], 'initial');
  assert.equal(groups.length, 2);
  assert.ok(groups.every((g) => g.sources[0].page !== 3));
  const runs = await finish();
  const ranks = runs.filter((r) => r.name === 'reading.retrieval.rerank');
  assert.deepEqual(
    ranks.map((r) => r.outputs.retrievalState),
    ['timeout', 'timeout'],
  );
  assert.deepEqual(
    ranks.map((r) => r.inputs.queryIndex),
    [0, 1],
  );
});

test('explicit cancellation cannot return unranked evidence', async (t) => {
  const controller = new AbortController();
  const { run, finish } = await fixture(t, 'full', async () => {
    controller.abort();
    return [3, 2, 1];
  });
  run.signal = controller.signal;
  await assert.rejects(currentDocument(run), { name: 'AbortError' });
  const runs = await finish();
  assert.equal(runs.find((r) => r.name === 'reading.retrieval.rerank').status, 'cancelled');
  assert.ok(!runs.some((r) => r.name === 'reading.retrieval.selection'));
});

test('deleting the document during reranking invalidates its candidates', async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { run, library, finish } = await fixture(t, 'full', async () => {
    started.resolve();
    await release.promise;
    return [1, 2, 3];
  });
  const hit = currentDocument(run);
  await started.promise;
  library.list = async () => ({ items: [items[1]] });
  await run.shelf.refresh();
  release.resolve();
  assert.deepEqual(await hit, []);
  const runs = await finish();
  assert.ok(
    runs
      .find((r) => r.name === 'reading.retrieval.selection')
      .outputs.decisions.every((d) => d.reason === 'stale'),
  );
});
