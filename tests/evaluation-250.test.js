import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { offlineOnly } from '../evals/companions/offline.js';
import { loadSuite, readVolumes, abilities, suiteHash } from '../evals/companions/comprehensive/dataset.js';
import { review, remainingReview } from '../evals/companions/review.js';
import { reviewPage } from '../evals/companions/reviewer.js';
import { renderReport } from '../evals/companions/report.js';
const offline = offlineOnly();
const { suiteExperiment, selectSuite, distribution } =
  await import('../evals/companions/comprehensive/experiment.js');
const { executeSuiteCase } = await import('../evals/companions/comprehensive/run.js');
const deck = loadSuite();
const card = (id) => deck.find((c) => c.id === id);

test('041 AC-1 两卷题面、判据、回顾窗口共同冻结，不能复用旧题号', () => {
  assert.equal(deck.length, 250);
  const main = selectSuite(deck, { volume: 'development' }),
    reserve = selectSuite(deck, { volume: 'reserved' });
  assert.equal(main.length, 200);
  assert.equal(reserve.length, 50);
  assert.ok(reserve.every((c) => !c.ref && !main.some((x) => c.family === x.family)));
  assert.equal(new Set(deck.filter((c) => c.ref).map((c) => c.origin + c.ref)).size, 120);
  assert.equal(card('B08').ref, card('B15').ref);
  assert.notEqual(card('B08').origin, card('B15').origin);
  assert.equal(
    Object.values(abilities).reduce((n, g) => n + g[1], 0),
    100,
  );
  assert.equal(selectSuite(deck, { group: 'DEFGH' }).length, 125);
  assert.equal(selectSuite(deck, { volume: 'reserved', group: 'E' }).length, 14);
  for (const change of [
    (d) => d[0].q.pop(),
    (d) => d[1].c.A24.answer.reverse(),
    (d) => (d[0].q[1].id = 'A01'),
    (d) => (d[0].m.windows = {}),
  ]) {
    const raw = readVolumes();
    change(raw);
    assert.throws(() => loadSuite(raw), /040/u);
  }
  for (const opt of [
    { case: 'A26' },
    { case: 'F13', group: 'F' },
    { volume: 'reserved', group: 'I' },
    { volume: 'x' },
    { group: '' },
  ])
    assert.throws(() => selectSuite(deck, opt));
});

test('041 AC-2 与 AC-3 来源修订停止整批，拒绝和删除不沿用上一次回看', async () => {
  for (const id of ['A19', 'A23', 'J07', 'J08', 'J09', 'J10']) {
    let host;
    const row = await executeSuiteCase(card(id), offline, (h) => (host = h));
    assert.equal(row.exception, false, id);
    assert.ok(
      row.checks.every((c) => ['pass', 'na'].includes(c.status)),
      id,
    );
    if (id === 'J08') {
      assert.deepEqual([row.plans, row.speeches, host.sent.length, host.queued.length], [0, 0, 0, 0]);
      assert.equal(row.turns[0].state, 'stopped');
      assert.equal((await host.turns()).length, 0);
    } else if (id === 'J07') {
      const body = JSON.parse(host.requests[0].at(-1).content);
      assert.deepEqual(
        body.recalledDiscussion.map((x) => [x.title, x.round]),
        [
          ['旅途', 1],
          ['车站', 1],
        ],
      );
      assert.doesNotMatch(JSON.stringify([host.requests, host.plans]), /花椒壳/u);
    } else if (id.startsWith('J')) {
      assert.equal(row.events.filter((e) => e.kind === 'ask').length, id === 'J09' ? 2 : 1);
      assert.doesNotMatch(JSON.stringify([host.requests, host.plans]), /红豆/u);
    }
  }
});

test('041 AC-4 单题不计算整组和全卷，双评仲裁、比较均绑定本次可见证据', async () => {
  const run = (extra) => suiteExperiment(offline, { case: 'F13' }, extra);
  const { report: base } = await run();
  assert.equal(base.suite.processIndex, null);
  assert.equal(base.suite.families[0].complete, false);
  assert.equal(base.summary.triples.length, 0);
  const t = base.tasks[0];
  const form = (reviewer, status) => ({
    reviewer,
    preferences: [],
    votes: t.points.map((p) => ({
      id: p.id,
      token: t.token,
      status,
      quote: t.turns[0].reply,
      reason: '模拟复核测试',
    })),
  });
  const a = form('A', 'pass'),
    b = form('B', 'fail'),
    c = form('C', 'pass');
  for (const forms of [[a], [a, b]])
    assert.equal(remainingReview(review([t], forms).totals), t.points.length);
  const { report: r } = await run({ forms: [a, b, c], baseline: base });
  assert.equal(remainingReview(r.manual.totals), 0);
  assert.equal(r.manual.totals.arbitrated, t.points.length);
  assert.equal(r.suite.progress[0].status, 'pass');
  assert.equal(r.comparison[0].label, '均符合');
  base.meta.rules = '旧版';
  assert.equal((await run({ baseline: base })).report.comparison[0].label, '不可比');
  const forged = structuredClone(a);
  forged.votes[0].quote = '无此原句';
  assert.throws(() => review([t], [forged]));
});

test('041 AC-4 与 AC-5 全卷经真实宿主离线执行，分组、失败证据、负对照与盲审一致', async () => {
  const { report: r, deck: cards } = await suiteExperiment(offline);
  assert.equal(r.meta.dataset, suiteHash);
  assert.equal(r.rows.length, 250);
  assert.equal(r.suite.families.length, 129);
  assert.equal(r.suite.families.filter((g) => g.expected > 1 && g.complete).length, 83);
  assert.equal(r.summary.triples.length, 6);
  assert.ok(r.summary.triples.every((t) => t.ids.every((id) => id.startsWith('F'))));
  assert.equal(r.suite.textbooks.length, 18);
  assert.equal(r.suite.volumes.reserved.groups.length, 9);
  assert.equal(r.suite.score, null);
  assert.equal(r.manual.totals.due, 746);
  assert.equal(r.suite.all.pass + r.suite.all.fail, 250);
  assert.equal(r.suite.all.pass, 250);
  assert.equal(r.summary.missing.length, 0);
  assert.equal(r.summary.critical.length, 0);
  assert.equal(
    r.suite.processIndex,
    Number(r.suite.all.groups.reduce((sum, g) => sum + (g.weight * g.pass) / g.size, 0).toFixed(2)),
  );
  assert.equal(r.suite.volumes.development.pass + r.suite.volumes.reserved.pass, r.summary.total.pass);
  assert.equal(r.suite.coverage.find((x) => x.kind === 'open' && x.branch === 'fixed').complete, 18);
  assert.equal(r.tests.length, 5);
  assert.ok(r.tests.every((t) => t.detected && t.findings.length));
  assert.deepEqual([r.meta.realCalls, r.meta.blocked, r.meta.realBudget], [0, 0, 0]);
  assert.equal(
    r.meta.calls,
    [...r.rows, ...r.tests].reduce((n, x) => n + x.plans + x.speeches, 0),
  );
  const ids = new Set();
  for (const [i, row] of r.rows.entries()) {
    assert.equal(row.id, cards[i].id);
    assert.equal(row.exception, false, row.id);
    assert.ok(row.events.length > 0 && row.turns.length > 0, row.id);
    assert.ok(row.checks.every((c) => c.id.startsWith(row.id + '.') && c.at <= row.events.length));
    for (const check of row.checks) {
      assert.ok(!ids.has(check.id));
      ids.add(check.id);
    }
    assert.equal(Object.keys(row.byStage).length, 4);
    assert.ok(
      Object.values(row.byStage).every((s) => ['pass', 'fail'].includes(s)),
      row.id,
    );
  }
  assert.doesNotMatch(
    JSON.stringify(r),
    /offline-fixture|Bearer |authorization:|DEEPSEEK_API_KEY|reasoning_content/iu,
  );
  const page = renderReport(r, cards),
    blind = reviewPage(r.tasks);
  assert.equal(page.match(/class="case"/gu).length, 250);
  assert.match(page, /参考|原话复核/u);
  assert.match(page, /无提示回顾/u);
  assert.doesNotMatch(blind, /已通过自动|<script src=|offline-fixture/u);
  assert.ok(!blind.includes(card('E01').bad));
  assert.ok(!blind.includes(card('E01').good));
  const prefs = {
    reviewer: 'A',
    votes: [],
    preferences: r.tasks.map((t) => ({ id: t.id, token: t.token, choice: 'skip', reason: '' })),
  };
  assert.equal(review(r.tasks, [prefs]).preferences.length, 250);
  const changed = structuredClone(r.rows);
  changed.find((v) => v.id === 'E01').hard = 'missing';
  assert.equal(distribution(changed, cards, r.manual, r.tasks).processIndex, null);
});

test('041 AC-5 旧命令与综合卷都不能切换为真实模式，拒绝越界参数', () => {
  for (const args of [
    ['--suite', '040', '--real'],
    ['--suite', '041'],
    ['--volume', 'reserved'],
    ['--suite', '040', '--volume', 'reserved', '--case', 'I01'],
  ]) {
    const run = spawnSync(process.execPath, ['evals/companions/cli.js', ...args], { encoding: 'utf8' });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /离线评测未完成/u);
  }
});

test('041 AC-3 获准的旧伙伴发言只可出现在本轮回看字段', async () => {
  const r = await executeSuiteCase(card('J07'), offline, (h) => {
    const receive = h.receive;
    h.receive = (messages) => {
      if (!h.plans[0]?.input) {
        const last = messages.at(-1);
        last.content = JSON.stringify({ ...JSON.parse(last.content), history: ['声音也能带路。'] });
      }
      return receive(messages);
    };
  });
  assert.equal(r.exception, false);
  assert.ok(r.checks.some((x) => x.key.startsWith('获准原话') && x.critical && x.status === 'fail'));
});
