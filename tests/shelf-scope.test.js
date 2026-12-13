import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createShelfSearch } from '../src/main/shelf-search.js';
import { traceStep } from '../src/main/ai/observability/runtime.ts';
import { flushMetrics } from '../src/main/ai/observability/metrics.ts';

const pages = ['alpha primary', 'alpha same-page', 'alpha primary', 'dense target', 'alpha unique'];
const vector = [1, ...Array(1023).fill(0)];
const tricky = "book') OR 1=1 --";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'reading-scope-'));
  const file = join(directory, 'index.sqlite3');
  const previous = process.env;
  process.env = { ...previous, READING_LANGSMITH_MODE: 'full', LANGSMITH_API_KEY: 'synthetic-only' };
  const traces = [];
  const embedded = [];
  const reranked = [];
  const unexpected = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) === 'http://127.0.0.1:11434/api/tags') {
      return Response.json({ models: [{ name: 'bge-m3:latest', digest: 'synthetic' }] });
    }
    if (String(url) === 'http://127.0.0.1:11434/api/embed') {
      const { input } = JSON.parse(options.body);
      embedded.push(...input);
      return Response.json({ embeddings: input.map(() => vector) });
    }
    if (String(url) === 'https://api.smith.langchain.com/runs/batch') {
      traces.push(...JSON.parse(Buffer.from(options.body).toString('utf8')).post);
      return new Response('{}');
    }
    unexpected.push(String(url));
    throw new Error('Unexpected service');
  });
  // More unauthorized hits than the per-lane recall depth. Filtering after LIMIT would lose the book.
  const texts = new Map([
    ['forbidden', Array.from({ length: 35 }, (_, i) => 'alpha alpha alpha PRIVATE ' + i)],
    ['book', pages],
    ['article', ['alpha first', 'alpha second', 'alpha third']],
    [tricky, ['alpha literal']],
  ]);
  const items = [...texts.keys()].map((id) => ({ id, title: id, kind: 'txt' }));
  const shelf = createShelfSearch(
    file,
    {
      list: async () => ({ items }),
      text: async (id) => ({ body: { pages: texts.get(id) } }),
    },
    {
      reranker: async (_query, passages) => {
        reranked.push([...passages]);
        return passages.map((text) =>
          text === 'alpha primary' ? 10 : text === 'dense target' ? 9 : text === 'alpha same-page' ? 8 : 1,
        );
      },
    },
  );
  const db = new DatabaseSync(file);
  t.after(async () => {
    shelf.close();
    await shelf.whenIdle();
    await flushMetrics();
    db.close();
    process.env = previous;
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(unexpected, []);
  });
  await shelf.refresh();
  await shelf.whenIdle();
  db.exec(`
    UPDATE snippets SET page=1 WHERE document='book' AND text='alpha same-page';
    UPDATE snippets SET source_start=id, source_end=id+length(text) WHERE document='book';
    UPDATE snippets SET page=NULL WHERE document='article';
  `);
  embedded.length = 0;
  return { shelf, db, embedded, reranked, traces };
}

test('限制条件在向量可用性、两路 SQL 及精排前生效，选取和追踪沿用原始行号与定位', async (t) => {
  const { shelf, db, embedded, reranked, traces } = await fixture(t);
  const allowed = ['book', 'article', 'book'];
  const task = traceStep(
    'reading.retrieval',
    'chain',
    () => ({}),
    () =>
      shelf.search('alpha', {
        allowedDocuments: allowed,
        exclude: 'article',
        distinctPages: true,
        perDocumentLimit: 5,
      }),
  );
  allowed.push('forbidden');
  const result = await task;
  await flushMetrics();
  assert.deepEqual(embedded, ['alpha']);
  assert.equal(reranked.length, 1);
  assert.deepEqual([...reranked[0]].sort(), [...pages].sort());
  assert.deepEqual(
    result.map((hit) => hit.text),
    ['alpha primary', 'dense target', 'alpha unique'],
  );
  assert.deepEqual(
    result.map((hit) => hit.page),
    [1, 4, 5],
  );
  const ids = db
    .prepare("SELECT id FROM snippets WHERE document='book' ORDER BY id")
    .all()
    .map((row) => row.id);
  const stage = (name) => traces.find((run) => run.name === 'reading.retrieval.' + name).outputs;
  for (const name of ['bm25', 'vector', 'fusion', 'rerank']) {
    const candidates = stage(name).candidates;
    assert.deepEqual(
      candidates.map((c) => c.id).sort((a, b) => a - b),
      name === 'bm25' ? ids.filter((id) => id !== ids[3]) : ids,
    );
  }
  const decisions = stage('selection').decisions;
  const selected = decisions.filter((d) => d.reason === 'selected').sort((a, b) => a.rank - b.rank);
  assert.deepEqual(
    selected.map((d) => d.id),
    result.map((hit) => hit.sourceStart),
  );
  assert.deepEqual(
    decisions
      .filter((d) => d.reason === 'duplicate')
      .map((d) => d.id)
      .sort((a, b) => a - b),
    ids.slice(1, 3),
  );
  for (const hit of result) {
    assert.equal(hit.document, 'book');
    assert.equal(hit.sourceEnd, hit.sourceStart + hit.text.length);
  }
  assert.doesNotMatch(JSON.stringify(traces), /PRIVATE/);
});

test('空范围、无交集及无向量的授权资料不会触发向量服务或精排，ID 按字面值匹配', async (t) => {
  const { shelf, db, embedded, reranked } = await fixture(t);
  for (const restriction of [
    { allowedDocuments: [] },
    { allowedDocuments: ['article'], only: 'book' },
    { allowedDocuments: ['article'], exclude: 'article' },
    { only: 'article', exclude: 'article' },
    { allowedDocuments: ["' OR 1=1 --"] },
    { allowedDocuments: [null] },
    { perDocumentLimit: 0 },
  ])
    assert.deepEqual(await shelf.search('alpha', restriction), []);
  db.prepare('UPDATE snippets SET vector=NULL WHERE document=?').run(tricky);
  const result = await shelf.search('alpha', { allowedDocuments: [tricky] });
  assert.deepEqual(
    result.map((hit) => hit.document),
    [tricky],
  );
  assert.deepEqual(embedded, []);
  assert.deepEqual(reranked, []);
  await assert.rejects(shelf.search('alpha', { allowedDocuments: [], signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
});

test('保留默认同源上限，显式限制与空页码去重互不干扰', async (t) => {
  const { shelf } = await fixture(t);
  const search = (options) => shelf.search('alpha', { semantic: false, limit: 12, ...options });
  assert.equal((await search({ allowedDocuments: ['book'] })).length, 2);
  assert.equal((await search({ only: 'book' })).length, 4);
  assert.equal((await search({ only: 'book', perDocumentLimit: 1 })).length, 1);
  const article = await search({ allowedDocuments: ['article'], perDocumentLimit: 3, distinctPages: true });
  assert.equal(article.length, 3);
  assert.ok(article.every((hit) => hit.page === null));
  const mixed = await search({
    allowedDocuments: ['book', tricky],
    perDocumentLimit: 4,
    distinctPages: true,
  });
  assert.equal(mixed.filter((hit) => hit.page === 1).length, 2);
  assert.deepEqual([...new Set(mixed.map((hit) => hit.document))].sort(), ['book', tricky].sort());
});
