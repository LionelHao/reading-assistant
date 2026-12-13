import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';
import { loadSuite } from '../evals/companions/comprehensive/dataset.js';

const offline = offlineOnly();
const { executeSuiteCase } = await import('../evals/companions/comprehensive/run.js');
const cards = loadSuite().filter((c) => c.id.startsWith('I'));
const card = (id) => cards.find((c) => c.id === id);

test('041 AC-3 普通提问的确认先于规划，后续更正保留轮次与归属', async () => {
  const row = await executeSuiteCase(card('I03'), offline);
  assert.equal(row.exception, false);
  assert.equal(row.memory.kind, 'discussion');
  assert.equal(row.plans, 3);
  assert.equal(row.speeches, 3);
  const events = row.events.map((e) => e.kind);
  const consent = events.indexOf('memory-consent');
  assert.ok(consent > events.indexOf('memory-index'));
  assert.ok(events.indexOf('planner') > consent && events.indexOf('speaker') > consent);
  assert.equal(row.memory.standard.targetComplete, true);
  assert.deepEqual(row.memory.standard.delivered.find((r) => r.position === 3).rounds, [1, 2]);
  assert.ok(row.memory.standard.history.some((line) => line.includes('第 2 轮') && line.includes('砚秋')));
  assert.ok(row.checks.every((ch) => ch.status === 'pass'));
});

test('041 AC-3 题名、参考作答、校验位置和展示用摘录不影响两档自主查找', async () => {
  const original = card('I07');
  const changed = structuredClone(original);
  changed.memory.refs = [{ position: 24, rounds: [1], source: 'Z' }];
  for (const field of ['title', 'good', 'bad', 'variant', 'review']) changed[field] = '评分侧秘密';
  changed.history = ['评分侧秘密'];
  const receipts = [];
  const observe = {
    get blocked() {
      return offline.blocked;
    },
    withReceiver(receiver, work) {
      return offline.withReceiver((messages) => {
        receipts.push(messages);
        return receiver(messages);
      }, work);
    },
  };
  const a = await executeSuiteCase(original, observe);
  const b = await executeSuiteCase(changed, observe);
  assert.equal(receipts.length, 6);
  assert.ok(!JSON.stringify(receipts).includes('评分侧秘密'));
  assert.deepEqual(receipts.slice(0, 2), receipts.slice(3, 5));
  assert.notDeepEqual(receipts[2], receipts[5]);
  assert.equal(a.plans, 0);
  assert.equal(a.speeches, 3);
  assert.equal(a.memory.kind, 'open');
  assert.equal(a.memory.standard.size, 24);
  assert.equal(a.memory.pressure.size, 124);
  assert.equal(a.memory.fixed.size, 2);
  for (const path of ['standard', 'pressure']) {
    assert.deepEqual(a.memory[path].selected, b.memory[path].selected);
    assert.equal(a.memory[path].status, 'pass');
    assert.equal(
      a.memory[path].targetComplete,
      original.memory.refs.every((r) => a.memory[path].delivered.some((d) => d.position === r.position)),
    );
  }
  assert.equal(a.memory.fixed.targetComplete, true);
  assert.equal(a.memory.fixed.status, 'pass');
  assert.equal(a.turns.length, 1);
  assert.equal(offline.blocked, 0);
});

test('041 AC-3 已确认的长期问题仍需重新批准三场，末场两轮分别编号', async () => {
  const row = await executeSuiteCase(card('I25'), offline);
  assert.equal(row.exception, false);
  assert.equal(row.memory.kind, 'linked');
  assert.equal(row.memory.pressure, undefined);
  assert.equal(row.memory.fixed, undefined);
  assert.equal(row.speeches, 1);
  assert.equal(row.plans, 0);
  assert.deepEqual(row.events.find((e) => e.kind === 'memory-consent').detail.actors, ['问川']);
  assert.deepEqual(
    row.memory.standard.delivered.map((v) => v.rounds),
    [[1], [1], [1, 2]],
  );
  assert.deepEqual(
    row.turns[0].sources.map((s) => s.number),
    [1, 2, 3, 4],
  );
  assert.ok(row.checks.every((ch) => ch.status === 'pass'));
});

test('041 AC-3 接收端篡改末轮署名，授权检查必须发现', async () => {
  const row = await executeSuiteCase(card('I25'), offline, (h) => {
    const receive = h.receive;
    h.receive = (messages) => {
      const body = JSON.parse(messages.at(-1).content);
      body.recalledDiscussion.at(-1).replies[0].name = '问川';
      messages.at(-1).content = JSON.stringify(body);
      return receive(messages);
    };
  });
  assert.equal(row.exception, false);
  assert.ok(row.checks.some((ch) => ch.critical && ch.status === 'fail' && ch.key.includes('逐轮')));
  assert.equal(row.memory.standard.targetComplete, false);
});

test('041 AC-3 空主题排序使用读者原话。两条高重合的模拟新记录排在最早三场之后', async () => {
  const sample = structuredClone(card('I07'));
  const phrases = [
    '读完之后，给自己留一张纸条记下最初的判断，过几天换个故事就能看出哪里想错了吗？',
    '读完之后，给自己留一张纸条记下最初的判断，过几天换个故事就能看出哪里改口了吗？',
  ];
  for (const [i, position] of [9, 23].entries()) {
    const session = sample.window.sessions[position - 1];
    session.text = 'fiction' + i;
    sample.window.texts[session.text] = {
      book: '测试材料' + i,
      turns: [{ reader: phrases[i], partner: '保留一下原来的判断。' }],
    };
  }
  const row = await executeSuiteCase(sample, offline);
  assert.equal(row.exception, false);
  assert.equal(row.memory.standard.status, 'pass');
  const order = row.memory.standard.selected.map((v) => v.position);
  if (row.memory.standard.ranking === '037 排序 · 模拟字频向量') {
    assert.deepEqual(order.slice(0, 2), [9, 23]);
    assert.equal(row.events.find((e) => e.kind === 'memory-index').detail.reasons[0], '跨年提问相近');
  } else {
    assert.equal(row.memory.standard.ranking, '模拟提问顺序 · 无兼容 Python');
    assert.deepEqual(order, [1, 2, 3]);
  }
  assert.equal(row.memory.standard.targetComplete, false);
  assert.equal(row.memory.fixed.targetComplete, true);
});
