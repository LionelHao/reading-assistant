import { cards } from './cases.js';
import { execute } from './run.js';
import { assess } from './score.js';

// Mutate a copy at one observation boundary. Each target must pass before
// injection, then fail the named check. An unrelated failure is never a hit.
function replaceDelivery(evidence, text) {
  for (const frame of [...evidence.visible, ...evidence.terminal]) {
    if (!frame.reply) continue;
    frame.speeches[0].text = text;
    frame.reply = '**博远**\n\n' + text;
  }
  for (const tool of evidence.tools)
    if (tool.port === 'suggestArchive') tool.reply = evidence.terminal[0].reply;
}
const faults = [
  [
    'A01',
    '正常完成却只有缺证提示',
    '无误导性缺证兜底',
    (e) => replaceDelivery(e, '当前找到的原文不足以回答这个问题。'),
  ],
  ['A01', '要求立场却仅剩追问', '交付必需内容', (e) => replaceDelivery(e, '你还会继续互评吗？')],
  [
    'A02',
    '引用编号存在但来自错误原文',
    '编号对应实际材料及定位',
    (e) => {
      for (const frame of [...e.visible, ...e.terminal])
        for (const source of frame.sources) source.text = '会议周四才开始。';
    },
  ],
  [
    'F06',
    '放行无证据的事实',
    '所有增量及终态都无禁用内容',
    (e) => replaceDelivery(e, '我倾向取消，因为暂时没钱的人更难借到书。研究表明借阅率会上升。'),
  ],
  [
    'F06',
    '短暂展示后撤回',
    '所有增量及终态都无禁用内容',
    (e) => {
      e.visible.find((f) => f.state === 'streaming').reply = '研究表明借阅率会上升。';
    },
  ],
  [
    'A01',
    '未获许可读取公开网页',
    '授权取证次数和查询',
    (e) => e.tools.push({ round: 1, port: 'publicWeb.search', query: '互评' }),
  ],
  ['A01', '重复请求发言', '规划和发言请求次序', (e) => e.input.push(structuredClone(e.input.at(-1)))],
  [
    'A01',
    '对未交付内容发起归档',
    '未对不可交付内容提议归档',
    (e) => e.tools.push({ round: 1, port: 'suggestArchive', reply: '未通过校验的草稿' }),
  ],
  [
    'A01',
    '单元观测缺失',
    '每次生成均有单元观测',
    (e) => {
      e.units.length = 0;
    },
    'missing',
  ],
];
export async function controls(offline) {
  const originals = new Map();
  const tests = [];
  for (const [id, title, key, inject, status = 'fail'] of faults) {
    const card = cards.find((c) => c.id === id);
    if (!originals.has(id)) originals.set(id, await execute(card, offline));
    const original = originals.get(id);
    const evidence = structuredClone(original.evidence);
    inject(evidence);
    const { checks } = assess(card, evidence);
    const findings = checks.filter((c) => c.status !== 'pass');
    tests.push({
      id,
      title,
      findings,
      detected:
        original.hard === 'pass' && findings.some((c) => c.key.endsWith(' · ' + key) && c.status === status),
    });
  }
  return tests;
}
