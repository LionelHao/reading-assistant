import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { prompt } from '../src/main/ai/prompts/index.ts';
import { scoreTurn, selectCases, selectionRequestMatches, summarize } from '../evals/book-metrics.js';

test('default live profile is six cases, no repeated or unknown IDs', () => {
  const expected = ['L2', 'P2', 'D1', 'N1', 'F3', 'S1'];
  assert.deepEqual(
    selectCases([]).map((row) => row.id),
    expected,
  );
  assert.deepEqual(
    selectCases(['--representative']).map((row) => row.id),
    expected,
  );
  assert.equal(selectCases(['--adaptive-only', '--cases=P2']).length, 1);
  assert.equal(selectCases(['--all']).length, 36);
  assert.throws(() => selectCases(['--cases=F3,F3']));
  assert.throws(() => selectCases(['--cases=unknown']));
  assert.throws(() => selectCases(['--all', '--cases=N1']));
});

test('all 36 routes run offline with synthetic evidence and no live endpoint', () => {
  const json = execFileSync(process.execPath, ['evals/offline.js'], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      LANGCHAIN_TRACING_V2: 'true',
      READING_LANGSMITH_METRICS: '1',
      READING_LANGSMITH_MODE: 'full',
      LANGSMITH_API_KEY: 'offline-fixture-only',
    },
  });
  const result = JSON.parse(json);
  assert.equal(result.scenarios, 36);
  assert.equal(result.turns, 39);
  assert.equal(result.routes.portable, 2);
  assert.equal(result.routes.whole_book, 2);
  assert.ok(result.routes.book_tool > 0);
  assert.ok(result.simulatedRequests >= result.turns);
});

test('selection scope is verified against actual request messages and exact original ranges', () => {
  const book = { id: 'version', title: '教材' };
  const question = '只看选区';
  const anchor = { page: 1, start: 2, end: 5, text: ' 选段' };
  const hit = { number: 1, title: book.title, page: 1, text: anchor.text.trim() };
  const input = { question, currentDocument: book.title, evidence: [hit] };
  const system = { role: 'system', content: prompt('portable.answer') };
  const user = { role: 'user', content: JSON.stringify(input) };
  const check = (messages) =>
    selectionRequestMatches(JSON.stringify({ messages, tools: [] }), anchor, book, question);
  assert.equal(check([system, user]), true);
  assert.equal(check([system, { role: 'assistant', content: '旧记录' }, user]), false);
  assert.equal(
    check([system, { ...user, content: JSON.stringify({ ...input, surroundingText: '相邻段落' }) }]),
    false,
  );
  assert.equal(
    check([system, { ...user, content: JSON.stringify({ ...input, evidence: [hit, hit] }) }]),
    false,
  );
  assert.equal(check([{ ...system, content: system.content + '邻段' }, user]), false);
  const turn = {
    reply: '结论 [1]',
    lookups: [{ query: question }],
    sources: [{ ...anchor, ...hit, document: book.id, kind: 'library' }],
  };
  const entry = { selection: [1, /选段/u], needs: [{ from: 1, to: 1, text: /选段/u }] };
  const score = (checks) => scoreTurn(entry, turn, book, ['前文 选段后文'], anchor, checks);
  assert.equal(score([true]).scopeRespected, true);
  assert.equal(score([]).scopeRespected, false);
  assert.equal(score([true, false]).scopeRespected, false);
  assert.equal(score([true]).anchorsValid, true);
  turn.sources[0].end = 4;
  assert.equal(score([true]).anchorsValid, false);
});

test('scoring separates missing retrieval from missing citations and reports missing usage', () => {
  const entry = {
    needs: [
      { from: 1, to: 1, text: /甲/u },
      { from: 2, to: 2, text: /乙/u },
    ],
  };
  const pages = ['甲', '乙'];
  const book = { id: 'document' };
  const turn = {
    reply: '甲 [1]',
    sources: pages.map((text, index) => ({
      kind: 'library',
      document: book.id,
      text,
      number: index + 1,
      page: index + 1,
      sourceStart: 0,
      sourceEnd: 1,
    })),
  };
  const score = () => scoreTurn(entry, turn, book, pages);
  const measured = score();
  assert.deepEqual(measured.retrieved, [true, true]);
  assert.deepEqual(measured.cited, [true, false]);
  turn.reply = '越界 [3]';
  assert.equal(score().anchorsValid, false);
  const summary = summarize([
    {
      adaptive: {
        ...measured,
        state: 'complete',
        elapsedMs: 12,
        modelRuns: [{ usage: { input: 10, output: 2, cacheRead: 4 } }, {}],
      },
    },
  ]);
  assert.equal(summary.fullyCited, 0);
  assert.equal(summary.cited, 1);
  assert.equal(summary.retrieved, 2);
  assert.equal(summary.inputTokens, 10);
  assert.equal(summary.missingUsage, 1);
});
