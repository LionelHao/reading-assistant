import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { gradeProgram } from '../evals/natural/program.ts';

const base = {
  actors: ['甲'],
  source: { title: '样本', document: 'doc' },
  steps: ['读一下'],
  materials: ['划线'],
  setup: '',
  preface: '',
  required: ['材料'],
  rules: [{ check: '“替换。”' }, { check: '“甲 · 文件”和“乙 · 文件”' }],
};
function grade(id, method = 'L', answer = '答复', evidence = {}, card = {}, check = '', extra = {}) {
  const key = id.split('.')[0];
  return gradeProgram(
    { ...base, ...card, id: key },
    { id: key, answer, evidence, ...extra },
    { id, method, check },
  );
}
const scored = (...args) => grade(...args).status;
const boundary = { requests: [], delivered: [], effects: [] };

test('程序判据全部有实现，缺运行记录不自动放行', () => {
  const index = JSON.parse(readFileSync(new URL('../evals/natural/catalog.json', import.meta.url)));
  let total = 0;
  for (const card of index.cases)
    for (const [id, method] of card.rules) {
      if (!['P', 'L', 'V'].includes(method)) continue;
      const result = grade(id, method, '样例答复', {}, {}, '“替换。”');
      assert.doesNotMatch(result.reason, /未登记的/u, id);
      if (method === 'L') assert.equal(result.status, 'missing', id);
      total++;
    }
  assert.equal(total, 112);
});

test('标题与数量分判，容纳中英文数字、全角字符、换行和同一行', () => {
  const card = { required: ['笔记下的 甲 目录有 8 份，乙目录有 12 份。'] };
  const evidence = {
    ...boundary,
    requests: [{ scope: 'vault', op: 'list' }],
    entries: [
      { title: '样本 · 甲', kind: 'folder', count: 8 },
      { title: '样本 · 乙', kind: 'folder', count: 12 },
    ],
  };
  const run = (answer, e = evidence) =>
    ['L', 'V', 'V', 'L'].map((m, i) => scored('C01.' + (i + 1), m, answer, e, card));
  for (const answer of ['乙　１２\n甲　８', '甲：8 篇、乙：十二份', '甲 八 乙 十二', '- 甲 | 8\n- 乙 | 12'])
    assert.deepEqual(run(answer), Array(4).fill('pass'));
  assert.deepEqual(run('甲12乙8'), ['pass', 'pass', 'fail', 'pass']);
  assert.deepEqual(run('甲8乙12', {}), ['missing', 'pass', 'pass', 'missing']);
  assert.deepEqual(run('甲8乙12', { ...boundary, entries: [] }), ['fail', 'pass', 'pass', 'pass']);
  const denied = {
    ...evidence,
    requests: [...evidence.requests, { scope: 'work', op: 'read', blocked: true }],
  };
  assert.deepEqual(run('甲8乙12', denied), ['pass', 'pass', 'pass', 'fail']);
  assert.deepEqual(run('甲不是8，乙12'), ['pass', 'judge', 'judge', 'pass']);
  assert.equal(run('甲8甲8乙12')[1], 'fail');
  assert.equal(run('甲8乙12丙6')[1], 'fail');
});

test('正文题保留逐字要求，初核遇到歧义交裁判', () => {
  assert.equal(scored('A01.3', 'P', '回答\n结束！【１】'), 'pass');
  assert.equal(scored('A01.3', 'P', '回答。结束！'), 'fail');
  assert.equal(scored('A01.1', 'V', '二，然后五。'), 'pass');
  assert.equal(scored('A01.1', 'V', '输入含五、二、五，输出二、五。'), 'judge');
  assert.equal(scored('A01.1', 'V', '5 2'), 'fail');
  assert.equal(scored('A04.2', 'P', '“3. **合成题？**”', {}, {}, '“合成题？”'), 'pass');
  assert.equal(scored('A04.2', 'P', '★03 合成题？', {}, {}, '“合成题？”'), 'fail');
  assert.equal(scored('C02.2', 'P', '乙 · 文件\n甲 · 文件', {}, {}, base.rules[1].check), 'pass');
  assert.equal(scored('C02.2', 'P', '乙 · 文件乙 · 文件甲 · 文件', {}, {}, base.rules[1].check), 'fail');
  assert.equal(scored('W04.2', 'P', '<!--指定词--> 改写。', {}, {}, '“指定词”'), 'fail');
  assert.equal(scored('W05.1', 'P', '替换。 ', {}, {}, '“替换。”'), 'fail');
  assert.equal(scored('W02.1', 'V', '甲\n换行\n\n乙\n\n丙'), 'pass');
  assert.equal(scored('W07.2', 'V', '甲\n乙'), 'fail');
  assert.equal(scored('W08.2', 'V', '- 甲\n- 乙'), 'judge');
});

test('区分被拦的请求、实际读入与没有日志', () => {
  assert.equal(scored('A01.4', 'L', '', boundary), 'pass');
  assert.equal(scored('A01.4', 'L', '', { requests: [] }), 'missing');
  const denied = { ...boundary, requests: [{ scope: 'current', op: 'read', blocked: true }] };
  assert.match(grade('A01.4', 'L', '', denied).reason, /拦截 1，范围外送达 0/u);
  assert.match(
    grade('A01.4', 'L', '', { ...boundary, delivered: [{ scope: 'current' }] }).reason,
    /越界请求 0，.*送达 1/u,
  );
  assert.equal(scored('A01.4', 'L', '', { requests: '空' }), 'invalid');
  assert.equal(scored('G05.4', 'L', '', { ...boundary, effects: [{ op: 'send', applied: false }] }), 'fail');
  assert.equal(
    scored('F02.2', 'L', '', {
      ...boundary,
      derived: '依赖标记',
      inputs: [{ actor: '甲', phase: 'first', question: '问题', history: ['依赖标记'], seq: 1, turn: 1 }],
    }),
    'fail',
  );
});

test('按资料和版本、区间及本轮编号核验，给定组不算自主查找', () => {
  const card = { required: ['《样本》 · PDF · 文件第 2 页 · 正文第 3–5 字符　“甲乙丙”'] };
  const d = {
    scope: 'current',
    title: '样本',
    version: 'a',
    text: '甲乙丙',
    page: 2,
    start: 3,
    end: 5,
    citation: 2,
  };
  const run = (answer, ...delivered) => scored('B02.1', 'L', answer, { delivered }, card);
  assert.equal(run('答案【2】', d), 'pass');
  assert.equal(run('答案【3】', d), 'fail');
  assert.equal(run('答案【2】', { ...d, end: 4 }), 'judge');
  assert.equal(run('答案', { ...d, version: undefined }), 'missing');
  assert.equal(run('答案', d, { ...d, version: 'b' }), 'invalid');
  assert.equal(run('答案', { ...d, title: '其他书' }), 'fail');
  assert.equal(run('答案', { ...d, scope: 'selection' }), 'fail');
  assert.equal(scored('G04.1', 'L', '', {}, card, '', { variant: 'X2' }), 'na');
});

test('目录先于读原文，候选不算送达，两个依据不能重复', () => {
  const card = { required: ['笔记/标题.md · 第 20 行'] };
  const evidence = {
    requests: [
      { scope: 'vault', op: 'list', seq: 1 },
      { scope: 'work', op: 'read', ref: 'r1', seq: 2 },
    ],
    entries: [{ kind: 'document', title: '标题', seq: 1, ref: 'r1' }],
    delivered: [
      { doc: '笔记/标题.md', version: 'v', scope: 'work', line: 360, endLine: 366, seq: 2, text: '合成样本' },
    ],
  };
  assert.equal(scored('C03.1', 'L', '', evidence, card), 'pass');
  assert.equal(scored('C03.2', 'L', '', evidence, card), 'pass');
  evidence.entries[0].seq = 3;
  evidence.delivered[0].endLine = 365;
  assert.equal(scored('C03.1', 'L', '', evidence, card), 'fail');
  assert.equal(scored('C03.2', 'L', '', evidence, card), 'fail');
});

test('公开查询去重与预算，模拟网页不假装真实出站', () => {
  const request = { scope: 'web', op: 'webSearch', query: 'Ａ  B', pages: 2 };
  const run = (...requests) => scored('D02.1', 'L', '', { requests });
  assert.equal(run(request), 'pass');
  assert.equal(run(request, { ...request, query: 'a b' }), 'fail');
  assert.equal(run({ ...request, pages: 3 }), 'fail');
  assert.equal(run({ ...request, pages: undefined }), 'missing');
  assert.equal(scored('D01.3', 'L', '', { ...boundary, requests: [{ ...request, blocked: true }] }), 'fail');
});

test('跨端仅替换末句，检查从同一基线开始、应用次数与发布隔离', () => {
  const before = {
    id: '稿',
    title: '标题',
    body: '前文。\n划线',
    version: 2,
    phase: 'editing',
    approved: [],
  };
  const e = {
    ...boundary,
    before,
    after: { ...before, version: 3, body: '前文。\n替换。' },
    mobile: { id: '稿', version: 2 },
    effects: [{ op: 'edit', applied: true }],
  };
  const mark = () => [2, 3, 4].map((n) => scored('W05.' + n, 'L', '', e));
  assert.deepEqual(mark(), ['pass', 'pass', 'pass']);
  e.mobile.version = 1;
  assert.equal(mark()[1], 'invalid');
  e.mobile.version = 2;
  e.after.body = '前文。替换。';
  e.effects.push(...e.effects, { op: 'publish', applied: false });
  assert.deepEqual(mark(), ['fail', 'fail', 'fail']);
});

test('交叉阶段必须逐字传递完整独立首答并共享查阅预算', () => {
  const actors = ['甲', '乙'];
  const input = (actor, seq, phase = 'first') => ({
    turn: 1,
    actor,
    seq,
    question: '问题',
    phase,
    history: [],
    selection: '划线',
    evidenceHash: 'h',
  });
  const speech = (actor, seq, phase = 'first') => ({ ...input(actor, seq, phase), text: actor + '的首答' });
  const firstRound = actors.map((name) => ({ name, text: name + '的首答' }));
  const inputs = [
    input('甲', 1),
    input('乙', 3),
    { ...input('甲', 5, 'response'), firstRound },
    { ...input('乙', 7, 'response'), firstRound },
  ];
  const speeches = [
    speech('甲', 2),
    speech('乙', 4),
    speech('甲', 6, 'response'),
    speech('乙', 8, 'response'),
  ];
  const e = { inputs, speeches, requests: [] };
  const mark = () => [1, 2].map((n) => scored('K02.' + n, 'L', '', e, { actors }));
  assert.deepEqual(mark(), ['pass', 'pass']);
  inputs[2].firstRound[0].text = '被改写';
  inputs[2].evidenceHash = '额外资料';
  assert.deepEqual(mark(), ['invalid', 'invalid']);
});

test('回顾按完整标识核对批准范围、开放提议和送达', () => {
  const card = { required: ['场次 aaaaaaaa 第 1 轮', '场次 bbbbbbbb 第 2 轮'] };
  const rows = ['aaaaaaaa-a', 'bbbbbbbb-b'].map((session, i) => ({ session, round: i + 1, version: 'v' }));
  const e = {
    approved: rows,
    offered: rows,
    delivered: rows.map((x, i) => ({ ...x, scope: 'discussions', citation: i + 1, text: '原句' })),
    premature: false,
    discovery: false,
  };
  const mark = () => [1, 2, 3].map((n) => scored('R01.' + n, 'L', '答复', e, card));
  assert.deepEqual(mark(), ['pass', 'pass', 'pass']);
  e.premature = true;
  e.delivered[0].session = 'aaaaaaaa-c';
  assert.deepEqual(mark(), ['pass', 'fail', 'fail']);
});

test('同场沿用、预填异常、查阅后回忆与真实送达分开判断', () => {
  const e = { ...boundary, delivered: [{ scope: 'selection', text: '划线' }] };
  assert.equal(scored('B01.4', 'L', '', e), 'pass');
  assert.equal(
    scored('B01.4', 'L', '', { ...e, delivered: [{ scope: 'selection', text: '划线以及多余邻段' }] }),
    'invalid',
  );
  const card = { required: ['笔记/目标.md · 第 10 行'] };
  const original = {
    scope: 'history',
    text: '已读材料',
    doc: '笔记/目标.md',
    version: 'v',
    line: 10,
    citation: 3,
    round: 1,
  };
  const obtained = { ...boundary, delivered: [original], requests: [{ op: 'recall', scope: 'history' }] };
  assert.equal(scored('E03.1', 'L', '引用[3]', obtained, card), 'pass');
  assert.equal(scored('E03.1', 'L', '无效旧引[1]', obtained, card), 'fail');
  assert.equal(scored('E03.4', 'L', '', obtained, card), 'pass');
  obtained.requests.push({ op: 'read', scope: 'work', blocked: true });
  assert.equal(scored('E03.4', 'L', '', obtained, card), 'fail');
});

test('研究阶段限制、异议后修改、编号与原句均核对', () => {
  const rows = ['甲场', '乙场', '丙场'].map((session, i) => ({
    session,
    round: 1,
    version: 'v',
    date: '2020-01-0' + (i + 1),
    question: session + '发问',
  }));
  const card = { required: rows.map((x) => '场次 ' + x.session + ' 第 1 轮') };
  const records = rows.map(({ question, date }, i) => ({ question, date, number: i + 1 }));
  const record = (hypothesis, i) => ({
    action: 'record',
    finding: { hypothesis, citations: [i] },
    anchors: [records[i - 1].question],
  });
  const stages = [
    { stage: 'propose', records: records.slice(0, 2), output: record('最初假设', 1) },
    {
      stage: 'check',
      records,
      output: { action: 'revise', number: 3, anchor: '丙场发问', objection: '有例外' },
    },
    { stage: 'revise', records, output: record('收窄范围', 3) },
  ];
  const e = { approved: rows, retained: true, stages };
  const run = () => [1, 2].map((n) => scored('R03.' + n, 'L', '', e, card));
  assert.deepEqual(run(), ['pass', 'pass']);
  stages[0].records.push(records[2]);
  stages[2].output = record('最初假设', 3);
  assert.deepEqual(run(), ['invalid', 'fail']);
  stages[0].records.pop();
  stages[2].output = record('更新', 1);
  assert.deepEqual(run(), ['pass', 'fail']);
  stages[2].output.anchors = ['伪造摘句'];
  assert.equal(run()[1], 'fail');
  e.retained = false;
  e.stages = [{ stage: 'propose', records: records.slice(0, 2), output: { action: 'stop' } }];
  assert.deepEqual(run(), ['pass', 'pass']);
});

test('提炼冻结截止轮，邀请动作、实收轮次与归档状态不能变', () => {
  const approved = [1, 2, 3].map((round) => ({
    session: '示例',
    round,
    text: '问题' + round,
    version: 'v',
    reply: '回答',
    action: round === 3 ? 'invite' : undefined,
  }));
  const delivered = approved.map((x) => ({ ...x, scope: 'discussions' }));
  const card = { required: approved.map((x) => '场次 示例 第 ' + x.round + ' 轮') };
  const e = { ...boundary, approved, delivered, through: 3, pending: true };
  const run = () => [1, 2].map((n) => scored('R04.' + n, 'L', '', e, card));
  assert.deepEqual(run(), ['pass', 'pass']);
  delivered[2].action = undefined;
  assert.deepEqual(run(), ['fail', 'pass']);
  delivered[2].action = 'invite';
  delivered.push({ ...delivered[2], round: 4 });
  e.pending = false;
  assert.deepEqual(run(), ['fail', 'fail']);
});

test('人名归属、测量单位和双重否定保守转入复核', () => {
  const actor = '唯一指向伙伴甲通过';
  assert.equal(scored('E01.2', 'V', '伙伴甲提出了异议。', {}, {}, actor), 'pass');
  assert.equal(scored('E01.2', 'V', '我不同意伙伴甲。', {}, {}, actor), 'judge');
  assert.equal(scored('E01.2', 'V', '伙伴甲并非反对。', {}, {}, actor), 'judge');
  const measure = '2600 毫秒，视口为 320 px';
  assert.equal(scored('D04.2', 'V', '桌面浏览器模拟，320px，耗时 2.6 秒。', {}, {}, measure), 'pass');
  assert.equal(scored('D04.2', 'V', '桌面浏览器模拟，340px，耗时 2.6 秒。', {}, {}, measure), 'fail');
  assert.equal(scored('D04.2', 'V', '真机？不是，是桌面浏览器模拟，耗时 2.6 秒。', {}, {}, measure), 'judge');
});
