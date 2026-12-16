import assert from 'node:assert/strict';
import test from 'node:test';
import { retryTarget } from '../src/main/domain/companion-turn.ts';

const roster = ['a', 'b', 'c', 'd'].map((id) => ({ id, name: id, version: 1 }));
const original = {
  id: 'turn',
  question: '如何决定先后顺序？',
  state: 'cancelled',
  speeches: roster.map(({ id }, i) => ({
    id: 'speech-' + id,
    name: id,
    partnerId: id,
    phase: 'first',
    version: 1,
    state: ['complete', 'failed', 'cancelled', 'pending'][i],
  })),
};

test('050 AC-5 目标按原轮次和发言核对，重试一人后不代选另一人', () => {
  const retried = { id: 'retry', retryOf: original.id, retrySpeech: 'speech-c' };
  for (const attempts of [[], [retried]]) {
    const history = [original, ...attempts];
    assert.equal(retryTarget(history, original, roster, 'speech-b').speech.partnerId, 'b');
    assert.throws(() => retryTarget(history, original, roster), /指定/u);
    for (const target of ['speech-a', 'speech-d', 'another-turn']) {
      assert.throws(() => retryTarget(history, original, roster, target), /找不到/u);
    }
    assert.throws(() => retryTarget(history, original, roster.slice(2), 'speech-b'), /已更新/u);
  }
  assert.throws(() => retryTarget([original, retried], original, roster, 'speech-c'), /已经重试/u);
  const old = { id: 'legacy', retryOf: original.id };
  assert.throws(() => retryTarget([original, old], original, roster, 'speech-b'), /已经重试/u);
  for (const action of ['web', 'recall']) {
    const restricted = { ...original, action };
    assert.throws(() => retryTarget([restricted], restricted, roster, 'speech-b'), /许可/u);
  }
});
