import assert from 'node:assert/strict';
import test from 'node:test';
import { unsupportedDetail } from '../src/main/ai/chains/companion.ts';

const seeds = '河东圃春播 80 粒豆种，第 7 天共发芽 60 粒。';
const rate = '第 7 天发芽率：共播 80 粒、发芽 60 粒，即 75% [1]（《田间试验笔记》第 5 页）。';
function check(claim, ...sources) {
  return unsupportedDetail(
    claim,
    sources.map((text, i) => ({ text, number: i + 1, kind: 'library', title: '记录' })),
  );
}

test('036 AC-2 同句有明确的总量和子量时复算比例，适用于其他动作和精确小数', () => {
  assert.equal(check(rate, seeds), undefined);
  assert.equal(check('共播 80 粒、发芽 60 粒，即 75%。', seeds), undefined);
  assert.equal(
    check('通过率：共申报８项，通过３项，即３７．５％ [1]。', '共申报8项，其中通过3项。'),
    undefined,
  );
  assert.equal(check('共申报 8 项，通过 0 项，通过率为 0%。', '申报8项，通过0项。'), undefined);
  assert.equal(check('共申报 8 项，通过 8 项，即 100%。', '申报8项，通过8项。'), undefined);
  assert.equal(check('申报8项，通过率为75%。', '申报8项，通过率为75%。'), undefined);
  assert.equal(check('春播80粒，发芽60粒，发芽率为75%。', '春播80粒，发芽60粒，发芽率为75%。'), undefined);
  const literal = '共申报8项，通过3项，即37.5%。';
  assert.equal(check(literal, literal, '另附申请表。'), undefined);
});

test('036 AC-2 拒绝错算、分母为零、四舍五入、数字拼接及错用其他来源的百分数', () => {
  for (const [claim, source] of [
    ['共申报0项，通过0项，即0%。', '共申报0项，通过0项。'],
    ['共申报3项，通过1项，即33.33%。', '共申报3项，通过1项。'],
    ['共申报2项，通过3项，即150%。', '共申报2项，通过3项。'],
    [rate.replace('75%', '85%'), seeds],
    [rate.replace('75%', '75.01%'), seeds],
    [rate.replace('80', '40').replace('60', '30'), seeds],
    [rate.replace('80', '60').replace('发芽 60', '发芽 80'), seeds],
    [rate.replace('60 粒', '60 株'), seeds],
    [rate.replace('发芽率', '移栽率'), seeds],
    [rate.replace('第 7', '第 8'), seeds],
    [rate.replace('、', '\n、'), seeds],
    [rate.replace('、', '。'), seeds],
    [rate.replace('即', '另有 6 粒，即'), seeds],
    [rate + '另有 6 粒未发芽。', seeds],
    [rate, '春播80粒，第7天共发芽60粒左右。'],
    [rate, '河东圃春播80粒左右，第7天共发芽60粒。'],
    [rate, '河东圃漏播80粒豆种，第7天共发芽60粒。'],
    [rate, '春播80粒，第7天共发芽60粒，随后更正。'],
    [rate.replace('75%', '75%/20'), seeds],
    [rate.replace('75%', '75%到85%'), seeds + '另一次为85%。'],
    [rate, '春播180粒，第7天共发芽160粒。'],
    [rate, '春播80粒，第7天发芽60株。'],
    [rate, '春播80株，第7天发芽60株。'],
    [rate, '春播80粒，第7天共发芽60粒，又播80粒。'],
    [rate, '春播80粒，第7天未发芽60粒。'],
    [rate, '未播80粒，第7天共发芽60粒。'],
    [rate, '春播80粒，第7天共移栽60粒。'],
    [rate, '发芽80粒，第7天播60粒。'],
    [rate, '春播80粒。第7天共发芽60粒。'],
    [rate, '春播80粒，\n第7天共发芽60粒。'],
  ])
    assert.equal(check(claim, source), 'unsupported_percentage', claim + source);
  assert.equal(check(rate, '春播80粒。', '第7天共发芽60粒。'), 'unsupported_percentage');
  assert.equal(check(rate.replace('75%', '85%'), seeds, '另一批为85%。'), 'unsupported_percentage');
  assert.equal(check('发芽率是75% [1]。', seeds), 'unsupported_percentage');
  assert.equal(check('原文写道“共播80粒、发芽60粒，即75%”。', seeds), 'unsupported_quote');
  assert.equal(check(rate + '《记录》写道“田间条件很适宜”。', seeds), 'unsupported_quote');
});
