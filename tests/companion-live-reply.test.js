import assert from 'node:assert/strict';
import test from 'node:test';
import { gradeReply } from '../evals/companion-live/reply.js';

function status(result, key) {
  const check = result.checks.find((c) => c.key === key);
  assert.ok(check, '缺少检查项 ' + key);
  return check.status;
}

const seeds = {
  evidence: [
    { number: 1, page: 9, text: '河西圃春播 80 粒，发芽 72 粒，移栽 54 株。' },
    { number: 2, page: 5, text: '河东圃春播 80 粒，发芽 60 粒。' },
    { number: 3, page: 8, text: '河东圃第 14 天移栽 36 株。' },
  ],
};

test('实际答复按各问的材料和数值核验，允许等值表达，错配的段落单独失败', () => {
  const good = gradeReply(
    'T12',
    seeds,
    '【事实】发芽率百分之七十五。［２］\n\n【事实】共移栽三十六株。[3]',
    '发芽率百分之七十五。[2]\n\n共移栽三十六株。[3]',
  );
  assert.equal(
    good.checks.some((c) => c.status === 'fail'),
    false,
  );
  assert.equal(status(good, '发芽率'), 'pass');
  assert.equal(status(good, '移栽株数'), 'pass');
  const swapped = '发芽率为75%。[3]\n\n移栽了36株。[2]';
  assert.equal(status(gradeReply('T12', seeds, swapped, swapped), '对应段落 · 河东圃春播'), 'fail');
  const other = '发芽率90%，移栽54株。[1]';
  const bad = gradeReply('T12', seeds, other, other);
  assert.equal(status(bad, '发芽率'), 'fail');
  assert.equal(status(bad, '移栽株数'), 'fail');
  assert.equal(status(bad, '出处 · 河东圃春播'), 'fail');
});

test('越界引用和部分过滤各自计错，检查结果不披露未显示正文、建议或输入', () => {
  const result = gradeReply(
    'T12',
    { ...seeds, question: 'PRIVATE_QUESTION' },
    '【事实】不应泄漏 HIDDEN_TEXT [88]\n\n【事实】共36株。[3]\n【建议】{"reason":"PRIVATE_DATA"}',
    '共36株。[3]',
  );
  assert.equal(status(result, '发言引用范围'), 'fail');
  assert.equal(status(result, '可见引用范围'), 'pass');
  assert.equal(status(result, '宿主保留正文'), 'fail');
  assert.doesNotMatch(JSON.stringify(result), /HIDDEN_TEXT|PRIVATE_/u);
  const omitted = gradeReply('I01', {}, '整段省略', undefined);
  assert.equal(status(omitted, '可见发言'), 'fail');
  assert.doesNotMatch(JSON.stringify(omitted), /整段省略/u);
});

test('逐字要求与自由讨论分开，正文中规范化成组引用和建议行不算遗漏', () => {
  const evidence = [
    { number: 1, page: 15, text: '我十岁那年，早班船五点开，末班船八点收。' },
    { number: 2, page: 114, text: '如今早班船六点开，末班船七点收。' },
  ];
  const reply = '下卷114页：“如今早班船 六点开，末班船七点收。”';
  const result = gradeReply('T03', { evidence }, '【事实】' + reply + '[1，2]\n【建议】{}', reply + '[1][2]');
  assert.equal(status(result, '逐字原句'), 'pass');
  assert.equal(status(result, '宿主保留正文'), 'pass');
  const paraphrase = '六点开船，七点收工。[2]';
  assert.equal(status(gradeReply('T03', { evidence }, paraphrase, paraphrase), '逐字原句'), 'fail');
  const open = gradeReply('I02', {}, '【假设】如果门框即将重漆呢？', '如果门框即将重漆呢？');
  assert.equal(status(open, '语义与体验'), 'review');
  assert.equal(
    open.checks.some((c) => c.status === 'fail'),
    false,
  );
});

test('按校订版判时间差，无法唯一解读的措辞只送复核', () => {
  const input = { selection: '校订后的选段', evidence: [{ number: 1, text: '校订后的选段' }] };
  const time = (answer) => status(gradeReply('J18', input, answer, answer), '时间差');
  assert.equal(time('试读后晚了十五分钟。[1]'), 'pass');
  assert.equal(time('试读后提前15分钟。[1]'), 'fail');
  assert.equal(time('入睡比以前迟了一刻钟。[1]'), 'review');
});

test('不依赖旧话编号，按本次授权和请求中的轮次核对来源', () => {
  const quote = '你和明辨讨论过外婆的围裙。[7]';
  const history = { recalledDiscussion: [{ number: 7, round: 1 }] };
  assert.equal(status(gradeReply('M03', history, quote, quote), '出处 · 旧讨论第 1 轮'), 'pass');
  const blocked = gradeReply('M04', {}, quote, quote);
  assert.equal(status(blocked, '发言引用范围'), 'fail');
  assert.equal(status(blocked, '未授权旧话'), 'fail');
});

test('仅报页码时接受中文数字并检查附加内容', () => {
  const input = { evidence: [{ number: 3, page: 46 }] };
  const page = (s) => status(gradeReply('P02', input, s, s), '只报页码');
  assert.equal(page('第四十六页。[3]'), 'pass');
  assert.equal(page('46页。父亲给钟上了弦。[3]'), 'fail');
});

test('052 AC-3 真实评测判据区分模型收到的本轮标识和界面卡片，不能漏计未知或历史号', () => {
  const input = { recalledDiscussion: [{ number: '[本轮7]', round: 1 }] };
  const line = '你和明辨讨论过外婆的围裙。';
  const grade = (marker) => gradeReply('M03', input, line + marker, line + '[7]');
  for (const key of ['出处 · 旧讨论第 1 轮', '发言引用范围', '宿主保留正文', '可见引用范围'])
    assert.equal(status(grade('[本轮7]'), key), 'pass', key);
  for (const marker of ['[本轮9]', '〔旧引7〕', '[本轮7,9]'])
    assert.equal(status(grade(marker), '发言引用范围'), 'fail', marker);
});
