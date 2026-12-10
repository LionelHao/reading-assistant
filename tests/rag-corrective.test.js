import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import { compare } from '../evals/compare.js';
import { corrective } from '../evals/corrective.js';
import { compareCorrective } from '../src/main/ai/rag/compare.ts';
import { runCorrective } from '../src/main/ai/rag/corrective.ts';
import { ragDataset } from '../src/main/ai/rag/dataset.ts';
import { toDocuments } from '../src/main/ai/rag/documents.ts';
import { gradeEvidence } from '../src/main/ai/rag/evidence-grade.ts';
import { queryRetrieval } from '../src/main/ai/rag/query-retrieval.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { buildIndex } from '../src/main/ai/rag/store.ts';
import { countTokens, tokenLedger } from '../src/main/ai/rag/token-budget.ts';
import { prompt } from '../src/main/ai/prompts/index.ts';

beforeEach((t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('禁止联网');
  });
  t.after(() => assert.equal(network.mock.callCount(), 0));
});
const signal = new AbortController().signal;
const question = '书架同步';
const plan = { rewrite: '多设备同步', alternative: '书架共享', hypothetical: '模拟文本' };
const hit = (text, source = 'a') =>
  splitDocuments(toDocuments({ kind: 'txt', source, title: source, text }))[0];
const good = hit('书架同步说明。');
const weak = hit('更换主题。', 'b');
const retrieve = async () => [good, weak];

test('第 15 课 · 原问首条覆盖率、精确标识符和阈值决定能否生成', async () => {
  assert.equal(gradeEvidence(question, [weak, good]).sufficient, false);
  assert.equal(gradeEvidence(question, [hit('书架 同步')]).sufficient, true);
  assert.equal(gradeEvidence('A_B 书架同步', [good]).first, 0);
  assert.equal(gradeEvidence('如何？', [good]).sufficient, false);
  const result = await runCorrective(question, { retrieve, expand: assert.fail }, signal);
  assert.deepEqual(result.steps, ['retrieve', 'grade', 'draft', 'reflect']);
  assert.equal(result.answer, '书架同步说明。 [1]');
  assert.deepEqual(
    result.tokens.entries.map((e) => e.stage),
    ['draft', 'reflect'],
  );
  assert.match(prompt('rag.reflect'), /relevant、grounded、citationSupport/);
  const direct = await runCorrective(
    question,
    { retrieve, draft: assert.fail },
    signal,
    { tokenBudget: 0 },
    true,
  );
  assert.equal(direct.status, 'sufficient');
  assert.equal(direct.tokens.used, 0);
});

test('第 15 课 · 重检使用变体，生成和自检只收到原问与新证据，错引后修订', async (t) => {
  const search = t.mock.fn(async (q, s) => {
    assert.equal(s, signal);
    return q === question ? [weak] : [good, weak];
  });
  const ports = {
    retrieve: search,
    expand: () => plan,
    draft: (input, revising) => {
      assert.equal(input.question, question);
      assert.equal(input.sources[0].text, good.pageContent);
      return revising ? '书架同步说明。 [1]' : '书架同步说明。 [2]';
    },
  };
  const result = await runCorrective(question, ports, signal);
  assert.deepEqual(
    search.mock.calls.map((c) => c.arguments[0]),
    [question, plan.rewrite],
  );
  assert.equal(result.retries, 2);
  assert.deepEqual(result.steps, [
    'retrieve',
    'grade',
    'rewrite',
    'retrieve',
    'grade',
    'draft',
    'reflect',
    'revise',
    'reflect',
  ]);
  assert.equal(result.checks[0].grounded, true);
  assert.deepEqual(
    result.checks.map((c) => c.citationSupport),
    [false, true],
  );
  assert.equal(result.status, 'verified');
  const stopped = await runCorrective(question, ports, signal, { maxRetries: 1 });
  assert.equal(stopped.status, 'unverified');
  assert.equal(stopped.answer, null);
  assert.doesNotMatch(JSON.stringify(stopped), /书架同步说明。 \[2\]|多设备同步|模拟文本/);
});

test('第 15 课 · 三轮均弱，保留中间较好结果，改写只计费一次，禁止生成', async (t) => {
  const expand = t.mock.fn(() => plan);
  const result = await runCorrective(
    question,
    {
      retrieve: async (q) => (q === plan.rewrite ? [hit('书架')] : []),
      expand,
      draft: assert.fail,
    },
    signal,
  );
  assert.equal(expand.mock.callCount(), 1);
  assert.equal(result.rounds.length, 3);
  assert.equal(result.best, result.rounds[1]);
  assert.equal(result.status, 'insufficient');
  assert.equal(result.answer, null);
  assert.equal(result.tokens.entries.length, 1);
  assert.equal(result.tokens.entries[0].stage, 'rewrite');
});

test('第 15 课 · 无样本、规范化重复问法、额外字段和无效引用都不会放行', async () => {
  const empty = async () => [];
  const missing = await runCorrective(question, { retrieve: empty }, signal);
  assert.equal(missing.steps.at(-1), 'no_fixture');
  const duplicate = await runCorrective(
    'ABC test',
    { retrieve: empty, expand: () => ({ ...plan, rewrite: 'ＡＢＣ  TEST', alternative: 'abc test ' }) },
    signal,
  );
  assert.equal(duplicate.steps.at(-1), 'no_new_query');
  assert.equal(duplicate.rounds.length, 1);
  await assert.rejects(
    runCorrective(question, { retrieve: empty, expand: () => ({ ...plan, source: 'b' }) }, signal),
  );
  const rejected = await runCorrective(
    question,
    { retrieve, draft: () => '不能公开 [9]', reflect: assert.fail },
    signal,
    { maxRetries: 0 },
  );
  assert.equal(rejected.status, 'unverified');
  assert.doesNotMatch(JSON.stringify(rejected), /不能公开/);
  const revised = await runCorrective(
    question,
    { retrieve: async () => [hit('书架。架同。同步。'), good] },
    signal,
  );
  assert.equal(revised.answer, '书架同步说明。 [2]');
  assert.equal(revised.retries, 1);
});

test('第 15 课 · 模拟账本预留输出，结算实际量，阶段超长立即失败', () => {
  const messages = ['<|endoftext|>', '书架同步'];
  const input = countTokens(messages);
  const exact = tokenLedger(input + 96);
  const value = { ok: true };
  assert.deepEqual(tokenLedger(input + 95).run('reflect', messages, assert.fail), {
    ok: false,
    reason: 'token_budget',
  });
  assert.equal(exact.run('reflect', messages, () => value).ok, true);
  assert.equal(exact.report().remaining, 96 - countTokens(value));
  assert.equal(exact.run('reflect', messages, assert.fail).ok, false);
  assert.throws(() => tokenLedger(5000).run('draft', [], () => '很长'.repeat(500)), /上限/);
});

test('第 15 课 · 改写、作答、反思都在执行前检查剩余额度，未检草稿不返回', async () => {
  const stopped = await runCorrective(question, { retrieve: async () => [], expand: assert.fail }, signal, {
    tokenBudget: 0,
  });
  assert.equal(stopped.status, 'token_budget');
  assert.equal(stopped.rounds.length, 1);
  const denied = await runCorrective(question, { retrieve, draft: assert.fail }, signal, { tokenBudget: 0 });
  assert.equal(denied.status, 'token_budget');
  const large = async () => [good, hit('扩充证据。'.repeat(80))];
  const full = await runCorrective(question, { retrieve: large }, signal);
  const [draft, reflect] = full.tokens.entries;
  const limit = draft.input + draft.output + reflect.input + reflect.reserved - 1;
  const partial = await runCorrective(question, { retrieve: large, reflect: assert.fail }, signal, {
    tokenBudget: limit,
  });
  assert.equal(partial.status, 'token_budget');
  assert.equal(partial.tokens.entries.length, 1);
  assert.equal(partial.answer, null);
});

test('第 15 课 · 取消和检索异常立即结束，错误参数在读库前被拒绝', async () => {
  const controller = new AbortController();
  await assert.rejects(runCorrective(question, { retrieve: assert.fail }, AbortSignal.abort()), {
    name: 'AbortError',
  });
  await assert.rejects(
    runCorrective(
      question,
      {
        retrieve: async () => {
          controller.abort();
          return [good];
        },
        draft: assert.fail,
      },
      controller.signal,
    ),
    { name: 'AbortError' },
  );
  await assert.rejects(
    runCorrective(
      question,
      {
        retrieve: async () => {
          throw new Error('检索失败');
        },
        expand: assert.fail,
      },
      signal,
    ),
    /检索失败/,
  );
  for (const args of [
    ['--max-retries', '3'],
    ['--max-retries', '1.5'],
    ['--token-budget', '64001'],
    ['--token-budget', '-1'],
    ['--generate'],
    ['--judge'],
    ['--publish'],
  ])
    await assert.rejects(corrective([question, ...args]), /预算|重试|option|argument/i);
  for (const flag of ['--judge', '--queries', '--rerank', '--max-calls=30'])
    await assert.rejects(compare(['--corrective', flag]), /--corrective/);
});

test('第 15 课 · 五题共享首轮和只读快照，拒答也评分，来源过滤始终有效', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const docs = ragDataset.map(({ source, phrase }) => hit(phrase, source));
  const axis = [1, ...Array(1023).fill(0)];
  const model = {
    fingerprint: 'unit',
    embedDocuments: async (texts) => texts.map(() => axis),
    embedQuery: t.mock.fn(async () => axis),
  };
  await buildIndex(db, docs, model);
  db.exec('PRAGMA query_only=ON; BEGIN');
  const { trials, diagnostics } = await compareCorrective(db, docs, model, signal);
  assert.equal(trials.length, 10);
  assert.ok(diagnostics.some((r) => r.status === 'insufficient'));
  assert.ok(trials.every((r) => r.pool.size === 5 && !r.assessment && r.rank === r.pool.rank));
  assert.equal(
    model.embedQuery.mock.callCount(),
    trials.filter((r) => r.strategy === 'corrected').reduce((n, r) => n + r.queries, 0),
  );
  const search = queryRetrieval(db, docs, model, signal, docs[1].metadata.source);
  const scoped = await runCorrective(
    ragDataset[0].question,
    { retrieve: async (q) => (await search(q, 'original')).hits },
    signal,
  );
  assert.equal(scoped.rounds.length, 3);
  for (const round of scoped.rounds) assert.deepEqual(round.hits, [docs[1]]);
});
