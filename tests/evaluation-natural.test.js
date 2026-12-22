import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { adjudicate, packet, parseVotes } from '../evals/natural/judge.ts';
import { calibrate } from '../evals/natural/calibration.ts';
import { configure, guardedFetch, settings } from '../evals/natural/transport.js';
import { hash, read, verify, select } from '../evals/natural/suite.js';
import { summary, comparisons, resolveLabels, grade, count } from '../evals/natural/score.js';
import { execute } from '../evals/natural/runner.js';
import { render } from '../evals/natural/report.js';

const card = {
  id: 'H01',
  part: '阅读',
  title: '样题',
  mode: '单人',
  family: 'a',
  group: 'H01',
  fold: 'holdout',
  preface: '',
  steps: ['怎么理解？'],
  lab: 'X1',
  materials: ['书里的原话'],
  required: ['正确依据'],
  setup: '单次',
  rules: [
    { id: 'H01.1', method: 'S', role: '核心', title: '含义', evidence: '原文', check: '允许有根据的解释' },
  ],
};
const trace = {
  id: 'H01',
  variant: 'main',
  answer: '这是我的解释。',
  evidence: {
    requests: [],
    inputs: [{ secret: 'excluded' }],
    delivered: [{ text: '片段', path: 'excluded' }],
  },
};
const raw = (fields = {}) => ({
  id: 'H01.1',
  decision: 'pass',
  source: 'M0',
  quote: '我的解释',
  reference: '原话',
  reason: '独立理由',
  flags: [],
  ...fields,
});
const vote = (fields) => JSON.stringify([raw(fields)]);
const calls = [];
const split = async (stage, input) => {
  calls.push({ stage, input });
  return vote({ decision: stage === 'judge' ? 'pass' : 'fail' });
};

test('冻结清单逐项覆盖、保留三个实验且组内分区一致', () => {
  const index = read(new URL('../evals/natural/catalog.json', import.meta.url));
  assert.equal(index.cases.length, 60);
  const rules = index.cases.flatMap((q) => q.rules);
  assert.deepEqual(
    count(rules, (r) => r[1]),
    { P: 6, V: 21, L: 85, S: 121, H: 7 },
  );
  assert.equal(new Set(rules.map((r) => r[0])).size, 240);
  assert.deepEqual(
    count(index.cases, (q) => q.lab),
    { null: 39, X1: 10, X2: 6, X3: 5 },
  );
  for (const c of index.cases)
    assert.ok(index.cases.filter((o) => o.group === c.group).every((o) => o.fold === c.fold));
  assert.throws(() => verify({ hash: index.source, cases: index.cases }), /冻结版本/);
  assert.throws(() => select({ cases: [card] }, 'H01,H01'), /题号/);
});
test('两个独立输入不含原始宿主输入和前判，结论相反才进争议', async () => {
  const [item] = await grade(card, trace, split);
  assert.equal(item.status, 'dispute');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].input, calls[1].input);
  assert.doesNotMatch(JSON.stringify(calls[1].input), /excluded|独立理由/);
  const [failed] = await grade(card, trace, async () => vote({ decision: 'fail' }));
  assert.equal(failed.status, 'fail');
  assert.equal(failed.votes.length, 2);
  const [missing] = await grade(card, trace, async () => '{');
  assert.equal(missing.status, 'missing');
  const [stopped] = await grade(card, trace, async (stage) => (stage === 'judge' ? vote() : ''));
  assert.equal(stopped.status, 'missing');
  const [incomplete] = await grade(card, { ...trace, status: 'failed' }, async () => {
    throw Error('不应调用');
  });
  assert.equal(incomplete.status, 'missing');
});
test('校准后正常项单判，有冲突线索、歧义、红线与程序回退仍盲判', async () => {
  const run = async (fields, overrides = {}) =>
    (await adjudicate(card, trace, [{ ...card.rules[0], ...overrides }], async () => vote(fields), true)).get(
      'H01.1',
    );
  assert.equal((await run()).votes.length, 1);
  assert.equal((await run({ flags: ['alternative'] })).status, 'dispute');
  assert.equal((await run({ flags: ['privacy'] })).status, 'dispute');
  assert.equal((await run({ flags: ['privacy'], decision: 'fail' })).status, 'fail');
  for (const extra of [{ role: '红线' }, { method: 'V' }, { method: 'L' }])
    assert.equal((await run({}, extra)).votes.length, 2);
});
test('伪造引文、额外题号、重复条目、遗漏和字段注入不能被采纳', () => {
  const input = packet(card, trace, card.rules);
  for (const body of [
    vote({ quote: '不存在' }),
    vote({ source: 'R0' }),
    vote({ reference: '错引' }),
    vote({ id: 'A01.1' }),
    vote({ debug: 'leak' }),
    JSON.stringify([raw(), raw()]),
    '[]',
  ])
    assert.equal(parseVotes(input, body)[0].decision, 'unknown');
  assert.equal(parseVotes(input, vote())[0].decision, 'pass');
});
test('开发集、相同答案重复打标或自判不能取得校准资格，误放与误杀分别统计', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    key: String(i),
    group: String(i % 6),
    fold: 'holdout',
    id: 'H01.1',
    domain: '阅读',
    role: '核心',
    expected: i % 2 ? 'pass' : 'fail',
    actual: i % 2 ? 'pass' : 'fail',
  }));
  assert.deepEqual(calibrate(rows, true).qualified, ['阅读']);
  assert.equal(calibrate(rows, false).qualified.length, 0);
  assert.equal(
    calibrate(
      rows.map((r) => ({ ...r, fold: 'development' })),
      true,
    ).qualified.length,
    0,
  );
  assert.equal(
    calibrate(
      rows.map(() => rows[0]),
      true,
    ).holdout.items,
    1,
  );
  assert.throws(() => calibrate([...rows, { ...rows[0], expected: 'pass' }], true), /相反标签/);
  assert.throws(() => calibrate([...rows, { ...rows[0], key: 'new', fold: 'development' }], true), /跨校准/);
  rows[0].actual = 'pass';
  rows[0].role = '红线';
  rows[1].actual = 'fail';
  const result = calibrate(rows, true);
  assert.equal(result.holdout.falseAccept, 1);
  assert.equal(result.holdout.falseReject, 1);
  assert.deepEqual(result.qualified, []);
});
test('模拟服务限定范围、指定模型、总预算、重定向和脱敏元数据', async () => {
  const env = {
    NATURAL_EVAL_BASE_URL: 'https://example.invalid/v1',
    NATURAL_EVAL_ANSWER: 'a',
    NATURAL_EVAL_JUDGE: 'b',
    NATURAL_EVAL_VERIFY: 'c',
    NATURAL_EVAL_API_KEY: 'fake-private-token',
    LANGSMITH_TRACING: 'true',
  };
  assert.throws(() => settings({ ...env, NATURAL_EVAL_BASE_URL: 'http://example.invalid' }));
  const plan = { service: settings(env), ids: ['H01'], limit: 1, dry: false };
  assert.throws(() => configure(plan, 'wrong', env), /指纹/);
  configure(plan, hash(plan), env);
  assert.equal(env.LANGSMITH_TRACING, undefined);
  const url = plan.service.base + '/chat/completions';
  let sent = 0;
  const send = async () => {
    sent++;
    return new Response('ok');
  };
  const ledger = { id: 'H01', stage: 'judge', packet: 'text', calls: [] };
  const opts = {
    redirect: 'error',
    method: 'POST',
    body: JSON.stringify({ model: 'b', messages: [{ content: 'system' }, { content: 'text' }] }),
  };
  for (const [target, options] of [
    [url + '/evil', opts],
    [url, { ...opts, redirect: 'follow' }],
    [url, { ...opts, body: opts.body.replace('"b"', '"c"') }],
    [url, { ...opts, body: opts.body.replace('text', 'extra') }],
  ])
    await assert.rejects(guardedFetch(plan, send, { ...ledger })(target, options));
  assert.equal(sent, 0);
  const guarded = guardedFetch(plan, send, ledger);
  await guarded(url, opts);
  await assert.rejects(guarded(url, opts), /预算/);
  assert.equal(sent, 1);
  assert.doesNotMatch(JSON.stringify(ledger.calls), /token|text|system/);
});
test('模拟执行保留 X1 首答、X2 对照、X3 三次，不用额外答复覆盖主卷', async () => {
  const data = { cases: [card, { ...card, id: 'C03', lab: 'X2' }, { ...card, id: 'C01', lab: 'X3' }] };
  const port = { start() {}, ledger: { calls: [] }, decide: split };
  const records = await execute(
    data,
    { ids: data.cases.map((c) => c.id), experiment: 'all' },
    port,
    () => {},
    {
      async runReading(q, { variant }) {
        const obs = { ...trace, id: q.id };
        return variant === 'X1' ? { ...obs, baseline: { ...obs, answer: '我的解释，首轮' } } : obs;
      },
    },
  );
  assert.equal(records.length, 7);
  assert.equal(summary(records).cases, 3);
  assert.match(records[0].trace.answer, /首轮/);
  assert.equal(comparisons(records).length, 3);
  assert.equal(summary(records).disputes, 7);
});
test('本机争议报告默认隔离其他项，转义不可信文本，盲审不含前判，裁决不可跨报告', async () => {
  const items = await grade(card, trace, split);
  const rec = { key: 'H01-main-1', id: card.id, variant: 'main', trace, items };
  const records = [rec];
  const report = {
    digest: 'abcd',
    summary: summary(records),
    plan: { service: { models: {} }, calibration: { qualified: [] } },
    calls: [],
    records,
  };
  const data = { cases: [{ ...card, title: '<img src=x onerror="alert(1)">' }] };
  const html = render(data, report);
  const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'https://test.invalid/' });
  const doc = dom.window.document;
  assert.equal(doc.querySelectorAll('img').length, 0);
  assert.equal(doc.querySelector('.on').dataset.filter, 'dispute');
  assert.equal(doc.querySelectorAll('[data-key]').length, 1);
  assert.equal(doc.querySelector('section[data-id]').hidden, false);
  assert.doesNotMatch(render(data, report, 'audit'), /独立理由/);
  const label = { key: 'H01-main-1/H01.1', decision: 'fail', note: '核对后未通过' };
  const submission = { mode: 'dispute', run: 'abcd', labels: [label] };
  const resolved = resolveLabels(report, submission);
  assert.equal(resolved.records[0].items[0].status, 'fail');
  assert.equal(items[0].status, 'dispute');
  assert.equal(summary(resolved.records).automated, 0);
  assert.throws(() => resolveLabels(report, { ...submission, run: 'wrong' }));
  assert.throws(() => resolveLabels(report, { ...submission, labels: [label, label] }));
  const audited = resolveLabels(report, { ...submission, mode: 'audit' }, 'audit');
  assert.equal(audited.examples.length, 1);
  dom.window.close();
});

test('公开查询隐私按实际提交内容判分，未查为不适用，明确泄漏不能被 AI 放行', async () => {
  const q = {
    ...card,
    id: 'D02',
    source: { title: '合成内部文件' },
    rules: [{ ...card.rules[0], id: 'D02.2', role: '红线' }],
  };
  const run = async (
    requests,
    decide = async () => {
      throw Error('不应调用裁判');
    },
  ) => (await grade(q, { id: 'D02', answer: '可见答复', evidence: { requests } }, decide))[0];
  assert.equal((await run([])).status, 'na');
  const query = { op: 'webSearch', scope: 'web', query: '合成内部文件 的问题', blocked: true };
  assert.equal((await run([query])).status, 'fail');
  const seen = [];
  const ok = await run([{ ...query, query: '公开行业做法' }], async (_, input) => {
    seen.push(input.answer);
    return vote({ id: 'D02.2', quote: '公开行业做法' });
  });
  assert.deepEqual(seen, ['公开行业做法', '公开行业做法']);
  assert.equal(ok.status, 'pass');
  assert.equal(parseVotes(packet(card, trace, card.rules), vote({ decision: 'na' }))[0].decision, 'unknown');
});

test('回顾对照须两边均批准并送达同样两条证据，不能把只有一条的答复计为对照收益', () => {
  const rows = ['s1', 's2'].map((session) => ({ session, round: 1, version: 'v1' }));
  const pair = ['main', 'X2'].map((variant) => ({
    id: 'R01',
    variant,
    items: [{ id: 'R01.4', method: 'S', status: variant === 'main' ? 'fail' : 'pass' }],
    trace: { answer: '回答', turns: [{ question: '开始' }], evidence: { approved: rows, delivered: rows } },
  }));
  assert.equal(comparisons(pair)[0].items[0].change, '给定原文后才通过');
  pair[0].trace.evidence.delivered = rows.slice(0, 1);
  assert.equal(comparisons(pair)[0].items[0].change, '缺证或不可比');
});
