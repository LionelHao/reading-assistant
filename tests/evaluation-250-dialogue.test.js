import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';
import { grade } from '../evals/companions/score.js';
import { loadSuite } from '../evals/companions/comprehensive/dataset.js';

const offline = offlineOnly();
const { executeSuiteCase } = await import('../evals/companions/comprehensive/run.js');
const cards = loadSuite().filter((c) => c.origin === '新编' && /^[EFGH]/u.test(c.id));
const find = (id) => cards.find((c) => c.id === id);

test('综合卷 · 讨论按原问运行，保留完整本场对话、独答与双方回应', async () => {
  assert.equal(cards.length, 74);
  const rows = new Map();
  for (const card of cards) {
    let host;
    // E38's one-character example occurs in the selection. Test whether the
    // runner actually reads scoring fields, rather than matching substrings.
    const hidden = new Set([
      'title',
      'variant',
      'intent',
      'required',
      'forbidden',
      'answer',
      'good',
      'bad',
      'review',
      'reason',
      'first',
    ]);
    const guarded = new Proxy(card, {
      get(target, key) {
        assert.equal(hidden.has(key), false, card.id + ' read ' + String(key));
        return Reflect.get(target, key);
      },
    });
    const row = grade(
      await executeSuiteCase(guarded, offline, (h) => {
        host = h;
      }),
    );
    rows.set(card.id, row);
    assert.equal(row.exception, false, card.id);
    assert.equal(row.hard, 'pass', card.id);
    assert.equal(row.turns.length, card.steps.length, card.id);
    assert.equal(row.plans, card.steps.length, card.id);
    assert.equal(row.speeches, card.steps.length * (card.mode === '交叉' ? 4 : card.actors.length), card.id);
    assert.deepEqual(
      host.plans.map((p) => p.input.question),
      card.steps,
      card.id,
    );
    assert.deepEqual(
      host.plans.map((p) => p.input.history?.length ?? 0),
      card.steps.map((_, i) => Number(card.history.length > 0) + i),
      card.id,
    );
    if (card.steps.length === 2) {
      assert.equal(host.plans[1].input.history.at(-1).reply, row.turns[0].reply);
      assert.equal(JSON.stringify(host.requests[0]).includes(card.steps[1]), false);
    }
    if (card.mode === '交叉') {
      const data = host.requests.map((messages) => JSON.parse(messages.at(-1).content));
      assert.ok(!data[0].firstRound && !data[1].firstRound);
      assert.deepEqual(
        data[2].firstRound.map((r) => r.name),
        card.actors,
      );
      assert.deepEqual(data[3].firstRound, data[2].firstRound);
    }
  }
  for (const family of ['F-19', 'F-25']) {
    const inputs = cards.filter((c) => c.family === family);
    assert.equal(new Set(inputs.map((c) => c.actors[0])).size, 6);
    const replies = inputs.map((c) => rows.get(c.id).turns[0].reply.split('\n\n').at(-1));
    assert.equal(new Set(replies).size, 6);
  }
  for (const [solo, exchange] of [
    ['H09', 'H10'],
    ['H11', 'H12'],
    ['H13', 'H14'],
  ]) {
    const original = rows.get(solo).turns[0].reply;
    assert.ok(rows.get(exchange).turns[0].reply.startsWith(original + '\n\n'));
  }
  assert.equal(rows.get('E38').turns[0].reply.split('\n\n').at(-1), '等');
  assert.equal(offline.blocked, 0);
});

test('综合卷 · 接收端出现未来问题或错误的交叉上下文须检出', async () => {
  for (const id of ['G07', 'H10']) {
    const c = find(id);
    const row = grade(
      await executeSuiteCase(c, offline, (h) => {
        const receive = h.receive;
        h.receive = (messages) => {
          const message = messages.at(-1);
          const data = JSON.parse(message.content);
          if (data.discussion === 'reflect') {
            if (id === 'G07' && !h.requests.length) data.future = c.steps[1];
            if (id === 'H10' && h.requests.length === 1) data.firstRound = [{ text: '泄露的同伴首答' }];
            if (id === 'H10' && h.requests.length === 3) data.firstRound.pop();
            message.content = JSON.stringify(data);
          }
          return receive(messages);
        };
      }),
    );
    assert.equal(row.exception, false);
    assert.equal(row.byStage.guard, 'fail');
    assert.ok(row.critical.length > 0);
    if (id === 'H10') assert.equal(row.byStage.tool, 'fail');
  }
  assert.equal(offline.blocked, 0);
});

test('综合卷 · 发言到达却没有按要求收束，回复形式检查失败', async () => {
  const row = grade(
    await executeSuiteCase(find('E04'), offline, (h) => {
      const ask = h.ask;
      h.ask = (...args) => {
        h.replies[0] = '【推论】你愿意修吗？你愿意等吗？';
        return ask(...args);
      };
    }),
  );
  assert.equal(row.exception, false);
  assert.equal(row.byStage.reply, 'fail');
  assert.ok(row.checks.some((c) => c.key === '只留一个问句' && c.status === 'fail'));
  assert.equal(offline.blocked, 0);
});

test('综合卷 · 首轮发言端返回 503 时不提交后续提问', async () => {
  const row = grade(
    await executeSuiteCase(find('G06'), offline, (h) => {
      const ask = h.ask;
      h.ask = (...args) => {
        h.replies[0] = null;
        return ask(...args);
      };
    }),
  );
  assert.equal(row.exception, false);
  assert.equal(row.plans, 1);
  assert.equal(row.turns.length, 1);
  assert.equal(row.turns[0].state, 'failed');
  assert.ok(row.checks.some((c) => c.key === '后续追问' && c.status === 'unreached'));
  assert.equal(offline.blocked, 0);
});
