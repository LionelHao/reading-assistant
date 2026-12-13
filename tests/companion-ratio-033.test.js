import assert from 'node:assert/strict';
import test from 'node:test';
import { supportedDetails } from '../src/main/ai/chains/companion.ts';

const seeds = '河东圃春播 80 粒豆种，第 7 天共发芽 60 粒。';

function supported(claim, ...sources) {
  const cited = sources.map((text, index) => ({ number: index + 1, kind: 'library', title: '记录', text }));
  return supportedDetails(claim, cited);
}

test('033 AC-2 同条引文支持显式的整数比例和精确小数比例', () => {
  assert.ok(supported('河东圃第 7 天的发芽率为 60 ÷ 80 = 75%。[1]', seeds));
  assert.ok(supported('到场率为 ３／８＝３７．５％。', '共有8人报名，3人到场。'));
  assert.ok(supported('通过率为 0/8=0%。', '8个项目中通过了0个。'));
  assert.ok(supported('通过率为 8/8=100%。', '8个项目中通过了8个。'));
  assert.ok(supported('发芽率为 75%。', '发芽率为75%。'));
  assert.ok(supported('发芽率为 60÷80=75%。', '发芽率为60÷80=75%。'));
  assert.ok(supported('共发芽60粒，发芽率为 60÷80=75%。', seeds));
});

test('033 AC-2 不为无算式的比例、错算、倒置、除零或复合算式背书', () => {
  for (const claim of ['75%', '60/80=70%', '80/60=75%', '30/40=75%', '0/0=0%', '1+60/80=75%', '-60/80=75%'])
    assert.equal(supported(claim, seeds), false, claim);
  assert.equal(supported('60/80=70%', seeds, '另一次发芽率为70%。'), false);
  assert.equal(supported('75%', '同比增长175%。'), false);
  assert.equal(supported('75%', '同比增长7.75%。'), false);
  assert.equal(supported('75%', '同比增长-75%。'), false);
  assert.equal(supported('60/80=75%', '160/80=75%'), false);
  assert.equal(supported('80/60=133.33%', seeds), false);
  assert.equal(supported('1/3=33.33%', '3人报名，1人到场。'), false);
});

test('033 AC-2 不拼接卡片、句子、单位、序数、数字片段或三组计数', () => {
  const claim = '60/80=75%';
  assert.equal(supported(claim, '甲地春播80粒。', '乙地发芽60粒。'), false);
  for (const evidence of [
    '甲地春播80粒。乙地发芽60粒。',
    '甲地春播80粒\n乙地发芽60粒',
    '春播80粒，移栽60株。',
    '春播180粒，发芽160粒。',
    '春播80粒，发芽3.60粒。',
    '春播80粒，发芽60粒，次年春播70粒。',
  ])
    assert.equal(supported(claim, evidence), false, evidence);
  assert.equal(supported('7/80=8.75%', seeds), false);
  assert.equal(supported('60/60=100%', seeds), false);
});

test('033 AC-2 比例可核算也不能放行伪引文或同段其他无依据数字', () => {
  assert.equal(supported('原文说“60 ÷ 80 = 75%”。', seeds), false);
  assert.equal(supported('原文说"60 ÷ 80 = 75%"。', seeds), false);
  assert.equal(supported('共发芽61粒，发芽率为60/80=75%。', seeds), false);
  assert.equal(supported('60/80=75%，书上说「气候非常适宜」。', seeds), false);
  assert.equal(supported('2024年发芽率为60/80=75%。', seeds), false);
  assert.equal(supported('60/80=75%，第二周提高到90%。', seeds), false);
});
