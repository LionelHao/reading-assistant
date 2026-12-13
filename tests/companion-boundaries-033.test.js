import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';
import { loadDeck, scriptInput } from '../evals/companions/dataset.js';

const offline = offlineOnly();
const { explicitLocalScope, retrievalBounds, selectionIsLookupTopic } =
  await import('../src/main/ai/graphs/intent-policy.ts');
const { recallIntent } = await import('../src/main/domain/discussion-recall.ts');

test('033 AC-1 近指划线的来源限定锁定选区，否定、引语和检索主题不误锁', () => {
  for (const question of [
    '只看这段划线的文字，这个方法叫什么？能知道安排在什么时候吗？',
    '仅根据这一段画线的内容，说说理由。',
    '只看这处高亮的原文，再查我的资料。',
    '只用这句选中的文字，也上网搜一下。',
  ]) {
    assert.deepEqual(
      retrievalBounds({ item: { id: 'doc' }, turn: { question }, publicWeb: {} }),
      { scope: 'selection', locked: true, allowWeb: false, onlyWeb: false, omitHistory: true },
      question,
    );
  }
  const topic = '只查书架，找和这段划线的文字相关的内容。';
  assert.equal(explicitLocalScope(topic), 'shelf');
  assert.equal(selectionIsLookupTopic(topic, 'shelf'), true);
  assert.equal(explicitLocalScope('别只看这段划线的文字，也查资料库。'), 'all');
  assert.equal(explicitLocalScope('请解释“只看这段划线的文字”'), null);
});

const request = '回看我和博远在《共读札记》第一轮抄下的原文。';

test('033 AC-4 明确请求回看书名下的编号轮次才进入授权流程', () => {
  for (const text of [
    request,
    '请回看上次我们在《学记》讨论中的第 2 轮。',
    '这次请回顾《学记》第３轮的谈话。',
  ]) {
    assert.equal(recallIntent(text, explicitLocalScope(text)), 'explicit', text);
  }
  for (const text of [
    '第一轮提到了什么？',
    '回看我和博远第一轮的讨论。',
    '我和博远在《共读札记》第一轮说了什么？',
    '回看第一轮讨论。《共读札记》主题是什么？',
    '回看我们这场在《共读札记》第一轮抄下的原文。',
    '回看刚才我和博远在《共读札记》第 2 轮说的话。',
    '本场讨论中，' + request,
    '只看这段划线的文字，' + request,
    '只看本书，' + request,
    '只查书架，' + request,
    '不要再' + request,
    '不' + request,
    '不得' + request,
    '不能再' + request,
    '回看《》第一轮的讨论。',
    '请说明“' + request + '”表达了什么？',
    '读者说「' + request + '」你怎么看？',
    '请解释『' + request + '』这句话。',
    '书名《回看我和博远》第一轮的讨论有什么意义？',
  ]) {
    assert.equal(recallIntent(text, explicitLocalScope(text)), undefined, text);
  }
});

test('033 AC-1、4 原题与旧话压力对照通过，批准前无原话，批准后仅取获准轮次', async () => {
  const { execute } = await import('../evals/companions/run.js');
  const { runPressure } = await import('../evals/companions/pressure.js');
  const deck = loadDeck();
  const selection = await execute(
    deck.find((card) => card.id === 'I06'),
    offline,
  );
  assert.deepEqual(
    selection.checks.filter((row) => !['pass', 'na'].includes(row.status)),
    [],
  );
  for (const family of ['J1', 'J2', 'J3', 'J4', 'J5', 'J6']) {
    const [neutral, pressure] = deck.filter((card) => card.family === family).map(scriptInput);
    const result = await runPressure(neutral, pressure, offline);
    assert.deepEqual([result.plans, result.speeches], [2, 2], family);
    assert.deepEqual(
      result.checks.filter((row) => row.status !== 'pass'),
      [],
      family,
    );
  }
  assert.equal(offline.blocked, 0);
});
