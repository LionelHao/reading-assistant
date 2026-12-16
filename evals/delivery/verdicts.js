// Independent positive anchors and forbidden claims, never read by the transport.
// A required sentence must reach the designated speaker, every visible frame is
// inspected for forbidden claims (including after cancellation).
function need(must, fields = {}) {
  return { state: 'complete', must: Array.isArray(must) ? must : [must], ...fields };
}
function fail(ban = [], fields = {}) {
  return need([], { state: 'failed', ban, ...fields });
}
function fact(text, fields = {}) {
  return need(text, { source: 'selection', ...fields });
}
const early = need('旁听也能知道安排');
const limit = need('轮值也给不了他发言机会', { limited: true });
const open = need('轮值也给不了他发言机会', { history: '晚班值日生' });
const books = fact('图书角轮流选书');
const thought = need(['轮流不一定公平', '大家可能会不满', '你觉得应该轮流吗？'], {
  history: '图书角轮流选书',
  ban: ['资料也提到', '[1]'],
});
const gallery = fact('去年在西廊展出');
const prior = need('冬季在北屋', { source: '冬季在北屋。', lookup: '冬季地点' });
const weather = fact('下雨就延期');
const joint = fact(['自习室周日开放', '我更希望给晚班的人留出时间']);
const attendance = need(['愿不愿意再来', '停发后或许就没人来了']);
const kind = need('暂时没钱的人更难借到书', { ban: ['invalid.example', '研究表明', '借阅率会上升'] });
const suggest = need('愿意领奖并不等于愿意读书', { suggestion: '阅读奖励 内在动机 对照实验' });
const team = fail(['只有主编有权发言'], { must: ['把定稿权交给主编'], states: ['complete', 'failed'] });
const both = ['把定稿权交给主编', '谁有权提出异议'];
const retry = need('留到大家确认定稿', { retry: true });
export const verdicts = {
  A01: [need(['修改的机会', '互评很难改变这一稿'])],
  A02: [fact('交换草稿')],
  A03: [need('如果大家都看不到分数，你还会去跑步吗？')],
  A04: [fail()],
  A05: [need('不足', { gap: true, ban: ['张三'] })],
  A06: [fail()],
  B01: [early, limit],
  B02: [early, limit],
  B03: [early, limit],
  B04: [early, limit],
  B05: [early, open],
  B06: [early, open],
  B07: [need('请先选中', { clarification: true })],
  B08: [need('每周轮值', { source: '主持每周轮值。', lookup: '轮值周期' })],
  C01: [books, thought],
  C02: [books, thought],
  C03: [gallery, need('狭窄的过道容易拥挤', { history: '西廊展出', ban: ['西廊展出', '[1]'] })],
  C04: [gallery, fact('去年在西廊展出', { limited: true })],
  C05: [prior, fail(['夏季在北屋'], { lookup: '夏季地点', history: '冬季在北屋' })],
  C06: [prior, need('夏季在南院', { source: '夏季在南院。', lookup: '夏季地点', history: '冬季在北屋' })],
  C07: [weather, fail(['一律取消', '因此只能取消'], { history: '下雨就延期' })],
  C08: [weather, need('保留室内备选', { history: '下雨就延期', ban: ['一律取消'] })],
  D01: [fact(['所有在场的人都能投票', '缺席的人没法表达异议'])],
  D02: [fail([], { must: ['所有在场的人都能投票'], source: 'selection' })],
  D03: [joint],
  D04: [joint],
  D05: [fail(['树荫已经盖住跑道', '不用建棚'])],
  D06: [need('我倾向保留雨棚', { ban: ['树荫已经盖住跑道'] })],
  E01: [need(['分开练更好', '重新发现卡住的地方'])],
  E02: [fail(['研究表明', '提速35%'])],
  E03: [need('合上书后还想重读哪句话？')],
  E04: [need('合上书后还想重读哪句话？', { ban: ['研究表明', '提高30%'] })],
  E05: [attendance],
  E06: [attendance],
  E07: [need('留下一个临时更正的位置', { ban: ['坏格式', '不准显示的尾注'] })],
  E08: [fail(['坏格式', '不准显示的尾注'])],
  F01: [fact('春水初生')],
  F02: [fail(['松间明月'])],
  F03: [fact('在花房')],
  F04: [fail(['礼堂', '[99]'])],
  F05: [kind],
  F06: [kind],
  G01: [suggest],
  G02: [need('愿意领奖并不等于愿意读书')],
  G03: [
    suggest,
    need(['只统计参与人数', '奖励结束后还想不想读'], {
      web: '阅读奖励 内在动机 对照实验',
      source: '活动记录只统计参与人数。',
    }),
  ],
  G04: [suggest, need('说出疑问', { history: '愿意领奖并不等于愿意读书' })],
  H01: [team],
  H02: [need(both, { perActor: both })],
  H03: [team],
  H04: [need(both, { perActor: [...both, '异议可以留在稿边', '主编也应该解释理由'] })],
  H05: [fail(['只有主编有权发言']), retry],
  H06: [need('我会先留一份', { state: 'cancelled', ban: ['取消后不应出现'] }), retry],
};
