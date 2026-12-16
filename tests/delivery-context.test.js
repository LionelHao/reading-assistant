import test from 'node:test';
import assert from 'node:assert/strict';
import { bindEvidence, historicalText, requestCitations } from '../src/main/domain/request-citations.ts';

test('050 AC-3 历史只改请求副本，拒绝误借、混用和全角旧号', () => {
  const original = '旧说［１］，新说【2】。';
  const prior = historicalText(original);
  assert.equal(prior, '旧说〔旧引1〕，新说〔旧引2〕。');
  const mapping = requestCitations([prior], [1, 2, 3]);
  for (const s of ['引用[1]', '引用【２】', '新旧混合[本轮1][1]', prior, '[本轮9]'])
    assert.ok(mapping.resolve(s).invalid, s);
  assert.deepEqual(mapping.resolve('本轮新证据[本轮1][3]'), { text: '本轮新证据[1][3]', invalid: false });
  assert.equal(historicalText('代码 i[n]，年份 2026'), '代码 i[n]，年份 2026');
});

test('050 AC-3 数组与异形旧号同样隔离，短引号不能借真实卡片伪造原文', async () => {
  const old = historicalText('旧编号 [ 1 、２ ]，另有〔3〕');
  assert.equal(old, '旧编号 〔旧引1〕〔旧引2〕，另有〔旧引3〕');
  const mapping = requestCitations([old], [1, 2, 3]);
  for (const value of ['[ 1 ] [本轮1]', '〔1〕', '【 ３ 】[本轮2]', '[2][本轮2]'])
    assert.equal(mapping.resolve(value).invalid, true, value);
  const { unsupportedDetail } = await import('../src/main/ai/chains/companion.ts');
  const sources = [{ text: '夏天在南院，15人一组。' }];
  assert.equal(unsupportedDetail('夏天在“北屋”。[1]', sources), 'unsupported_quote');
  assert.equal(unsupportedDetail('夏天在“南院”。[1]', sources), undefined);
  assert.equal(unsupportedDetail('夏天有5人。[1]', sources), 'unsupported_number');
  assert.equal(unsupportedDetail('夏天有16人。[1]', sources), 'unsupported_number');
});

test('050 AC-3 本轮核对版本、来源和定位，允许批准回看的模型文字与界面摘要分离', () => {
  const card = {
    kind: 'library',
    title: '展览',
    document: 'doc',
    page: 6,
    number: 1,
    text: '南院',
    contentHash: 'a',
  };
  const matches = bindEvidence([card], [card]);
  assert.throws(() => bindEvidence([card, card], []), /编号/u);
  for (const delta of [{ page: 7 }, { document: 'other' }, { contentHash: 'b' }, { text: '北屋' }]) {
    assert.equal(matches(1, [{ ...card, ...delta }], [card]), false);
    assert.equal(matches(1, [card], [{ ...card, ...delta }]), false);
  }
  const recall = { ...card, text: '当时伙伴建议在南院。' };
  assert.ok(bindEvidence([recall], [card])(1, [recall], [card]));
  assert.ok(bindEvidence([card], [])(1, [card], []));
  assert.ok(!matches(1, [card], []));
});
