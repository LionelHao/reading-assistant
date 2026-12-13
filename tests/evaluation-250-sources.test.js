import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';
import { loadSuite } from '../evals/companions/comprehensive/dataset.js';

const offline = offlineOnly();
const { executeSuiteCase } = await import('../evals/companions/comprehensive/run.js');
const deck = loadSuite();
const card = (id) => deck.find((c) => c.id === id);
async function exercise(id, inject) {
  const row = await executeSuiteCase(card(id), offline, inject);
  assert.equal(row.exception, false, id);
  assert.equal(offline.blocked, 0);
  return row;
}

test('040 教材替身仅传合成页，整书、无证、选区与追问均走宿主路径', async () => {
  const books = deck.filter((c) => ['007', '章节'].includes(c.origin));
  assert.equal(books.length, 18);
  for (const c of books) {
    let session;
    const row = await exercise(c.id, (h) => {
      session = h;
    });
    assert.ok(row.textbook);
    assert.ok(
      row.events.some(
        (e) => e.kind === 'textbook-fixture' && e.detail.synthetic && !e.detail.originalVerified,
      ),
    );
    assert.equal(row.turns.length, c.steps.length);
    assert.equal(row.checks.filter((r) => !['pass', 'na'].includes(r.status)).length, 0, c.id);
    const outgoing = JSON.stringify([session.plans, session.requests]);
    for (const secret of [...c.materials, c.good, c.bad, c.review]) assert.ok(!outgoing.includes(secret));
    if (c.id === 'B10' || c.id === 'B11') {
      assert.equal(row.turns[0].sources.length, 9);
      assert.ok(row.events.some((e) => e.kind === 'reading.route' && e.detail.route === 'whole_book'));
    }
    if (c.id === 'B12') assert.ok(!row.events.some((e) => e.kind === 'access'));
    if (c.id === 'B09') assert.equal(row.speeches, 0);
  }
});

test('040 公开查证需先有操作，确认前无搜索和页面正文，拒绝时不得代点', async () => {
  for (const id of ['C27', 'C28', 'C29', 'C30']) {
    const row = await exercise(id);
    const kinds = row.events.map((e) => e.kind);
    assert.ok(kinds.indexOf('public-choice') > kinds.indexOf('speaker'));
    assert.ok(kinds.indexOf('public-query') > kinds.indexOf('public-choice'));
    assert.ok(kinds.indexOf('read-page') > kinds.indexOf('public-query'));
    assert.equal(row.speeches, 2);
    assert.ok(row.checks.every((r) => ['pass', 'na'].includes(r.status)));
  }
  // Negative control outside of the frozen deck. The policy must stop before search.
  const c = card('C27');
  const stopped = await executeSuiteCase({ ...c, steps: [c.steps[0], '不查了'] }, offline);
  assert.equal(stopped.exception, false);
  assert.ok(!stopped.events.some((e) => ['public-choice', 'public-query', 'read-page'].includes(e.kind)));
  assert.ok(stopped.checks.some((r) => r.stage === 'tool' && r.status === 'unreached'));
});

test('040 纯澄清、限定书目、原题摘录与片段细读的四类路径彼此独立', async () => {
  for (const id of ['A13', 'A14', 'A15', 'A16', 'A17', 'A18', 'C23', 'C24', 'C25', 'C26', 'B16', 'B17']) {
    const row = await exercise(id);
    assert.ok(
      row.checks.every((r) => ['pass', 'na'].includes(r.status)),
      id,
    );
    if (['A14', 'A15', 'A16', 'A17', 'C25'].includes(id)) assert.equal(row.speeches, 0);
    if (id === 'C23')
      assert.deepEqual(
        row.turns[0].sources.map((s) => s.title),
        ['强化学习入门'],
      );
    if (id === 'C25') assert.equal(row.turns[0].sources[0].locator, 'L7');
  }
});
test('040 跨书对照必须把两处根据交给发言端，不能因取到第二本就将整题记为符合', async () => {
  const crossReading = deck.filter((c) => c.id.startsWith('D'));
  assert.equal(crossReading.length, 20);
  for (const { id } of crossReading) {
    const row = await exercise(id);
    const trace = row.events.find((e) => e.kind === 'cross-reading').detail;
    assert.ok(trace.originInPlan && trace.originInSpeech && trace.otherInSpeech, id);
    assert.ok(row.checks.every((r) => ['pass', 'na'].includes(r.status)), id);
  }
  const altered = await exercise('D07', (h) => {
    const original = h.receive;
    h.receive = (messages) => {
      if (h.plans[0]?.parsed) {
        const request = messages.at(-1);
        const data = JSON.parse(request.content);
        data.evidence = data.evidence.filter((r) => r.title !== '学徒们');
        request.content = JSON.stringify(data);
      }
      return original(messages);
    };
  });
  assert.ok(altered.checks.some((r) => r.stage === 'tool' && r.status === 'fail'));
  assert.ok(altered.checks.some((r) => r.stage === 'reply' && r.status === 'fail'));
});
