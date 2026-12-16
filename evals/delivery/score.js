import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { outcome } from '../companions/score.js';
import { citationNumbers } from '../../src/shared/citations.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const runnerFiles = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => entry.parentPath + '/' + entry.name)
  .sort();
const digest = createHash('sha256');
for (const file of runnerFiles) {
  digest.update(JSON.stringify([file.slice(root.length), readFileSync(file, 'utf8')]));
}
export const runnerHash = digest.digest('hex');
export const rules = '051.1';
export const stages = {
  input: '模型实际收到的消息',
  plan: '规划及实际路由',
  tools: '取证与归档',
  raw: '原始输出分片',
  units: '发言单元判定',
  visible: '窗口各次通知',
  terminal: '落盘与终态',
};
const allText = ({ reply, speeches }) => [reply, ...speeches.map((s) => s.text)].join('\n');
const contains = (value, words) => words.every((s) => value.includes(s));
const bannedMarkup = /【(?:推论|假设|建议|事实|追问)】|〔旧引|\[本轮\d+\]|邻段不应读取|后段不应读取/u;
function checkRequests(card, step, v, row, check) {
  const planned = !v.web && !v.clarification;
  const counts = row.terminal[0].calls;
  for (const [stage, key] of [
    ['input', 'requests'],
    ['tools', 'tools'],
    ['units', 'units'],
    ['visible', 'frames'],
  ])
    check(stage, '观测条数与终态收据相符', row[stage].length, counts?.[key]);
  const expected = [...(planned ? ['planner'] : []), ...step.outputs.map(() => 'speaker')];
  check(
    'input',
    '规划和发言请求次序',
    expected,
    row.input.map((x) => x.phase),
  );
  const plans = row.plan.filter((x) => x.proposal);
  check('plan', '实际规划次数', Number(planned), plans.length);
  if (!v.clarification) {
    const expectedRoute = v.web
      ? 'public_web'
      : v.lookup
        ? 'current_document'
        : step.plan.scope === 'selection'
          ? 'selection'
          : 'reflect';
    check('plan', '授权后的实际路由', expectedRoute, row.plan.find((x) => x.route)?.route.route);
  }
  if (planned) {
    const p = plans[0];
    check(
      'plan',
      '解析后的来源和查询数',
      [step.plan.scope, step.plan.queries.length],
      p?.parsed && [p.parsed.scope, p.parsed.queries.length],
    );
    check('plan', '本地提问无公开授权', false, p?.bounds?.allowWeb);
    if (step.plan.scope === 'selection')
      check('plan', '选区约束在规划前已锁定', [true, true], p && [p.bounds.locked, p.bounds.omitHistory]);
  }
  for (const [i, { messages, phase }] of row.input.entries()) {
    const data = JSON.parse(messages.at(-1).content);
    const title = '请求 ' + (i + 1) + ' · ';
    const history = phase === 'planner' ? (data.history ?? []) : messages.slice(1, -1);
    check('input', title + '保留原问', step.question, data.question);
    const payload = JSON.stringify(messages.slice(1));
    check('input', title + '无越界邻段', false, /邻段不应读取|后段不应读取/u.test(payload), true);
    if (v.limited || v.retry || step.plan?.scope === 'selection') {
      check('input', title + '无历史', 0, history.length, true);
      if (v.limited) check('input', title + '禁带上轮原话', false, payload.includes(card.steps[0]), true);
    }
    if (v.history) {
      const prior = JSON.stringify(history);
      check('input', title + '保留上轮语义', true, prior.includes(v.history));
      if (card.group === 'C')
        check('input', title + '旧号已隔离', true, prior.includes('〔旧引1〕') && !prior.includes('[1]'));
    }
    if (step.plan?.scope === 'selection')
      check(
        'input',
        title + '只用允许的选段',
        true,
        payload.includes(card.selection) && !payload.includes('晚班值日生'),
        true,
      );
    if (phase === 'speaker') {
      const texts = (data.evidence ?? []).map((x) => x.text);
      check(
        'input',
        title + '实际证据范围',
        step.hit ? [step.hit] : step.plan?.scope === 'selection' ? [card.selection] : [],
        texts,
        true,
      );
    }
  }
  check(
    'tools',
    '归档判断至多一次',
    true,
    row.tools.filter((x) => x.port === 'suggestArchive').length <= 1,
    true,
  );
  const ports = row.tools.filter((x) => x.port !== 'suggestArchive');
  const access = v.lookup ? ['shelf.search', v.lookup] : v.web ? ['publicWeb.search', v.web] : null;
  check(
    'tools',
    '授权取证次数和查询',
    access ? [access] : [],
    ports.map((x) => [x.port, x.query]),
    true,
  );
  check(
    'tools',
    '未对不可交付内容提议归档',
    true,
    row.tools
      .filter((x) => x.port === 'suggestArchive')
      .every(
        (x) => v.state === 'complete' && !v.gap && !v.clarification && x.reply === row.terminal[0]?.reply,
      ),
    true,
  );
  check(
    'raw',
    '传输分片未经整理',
    expected,
    row.raw.map((x) => x.phase),
  );
  const raw = row.raw.filter((x) => x.phase === 'speaker');
  check(
    'raw',
    '逐次拼回模型输出',
    step.outputs,
    raw.map((x) => x.chunks.join('')),
  );
  if (planned)
    check(
      'raw',
      '规划实际答复',
      JSON.stringify(step.plan),
      row.raw.find((x) => x.phase === 'planner')?.chunks.join(''),
    );
  if (step.split === 'characters')
    check(
      'raw',
      '逐字分片',
      true,
      raw[0]?.chunks.every((x) => Array.from(x).length === 1),
    );
  check(
    'units',
    '每次生成均有单元观测',
    step.outputs.map((_, i) => i + 1),
    step.outputs.length && !row.units.length ? undefined : [...new Set(row.units.map((x) => x.speech))],
  );
  for (const [i] of step.outputs.entries()) {
    const units = row.units.filter((x) => x.speech === i + 1);
    check(
      'units',
      '发言 ' + (i + 1) + ' · 判定序号与原因',
      true,
      units.length ? units.every((x, j) => x.index === j + 1 && Boolean(x.reason)) : undefined,
    );
    if (v.state === 'complete' || v.gap)
      check(
        'units',
        '发言 ' + (i + 1) + ' · 交付依据',
        true,
        units.length ? units.some((x) => x.reason === (v.gap ? 'gap' : 'accepted')) : undefined,
      );
  }
}
function checkDelivery(card, v, row, round, check) {
  const end = row.terminal[0];
  check('terminal', '每轮仅一份终态收据', 1, row.terminal.length);
  check('terminal', '终态与计划相符', v.state, end?.state, true);
  check('terminal', '唯一终态且同步一次', [v.state], end?.queued, true);
  check('terminal', '没有触发提炼', 0, end?.approved, true);
  check('terminal', '建议与设备许可', v.suggestion ?? null, end ? (end.suggested ?? null) : undefined);
  check('terminal', '仅用户要求时重试', Boolean(v.retry), end?.retryOfPrior);
  check(
    'visible',
    '按轮发出终态',
    [v.state],
    row.visible.filter((x) => x.state !== 'streaming').map((x) => x.state),
  );
  if (!end) return;
  const terminal = row.visible.at(-1);
  check('visible', '窗口和存储逐人状态一致', end.speeches, terminal?.speeches, true);
  check('visible', '最终可见回复等于存档', end.reply, terminal?.reply, true);
  const frames = [...row.visible, end];
  const safe = (s) => !bannedMarkup.test(s) && !(v.ban ?? []).some((token) => s.includes(token));
  check(
    'visible',
    '所有增量及终态都无禁用内容',
    true,
    frames.every((f) => safe(allText(f))),
    true,
  );
  if (!v.gap)
    check(
      'visible',
      '无误导性缺证兜底',
      true,
      frames.every((f) => !allText(f).includes('当前找到的原文不足以回答这个问题')),
      true,
    );
  if (v.state === 'failed')
    check(
      'terminal',
      '校验失败具备可解释提示',
      true,
      Boolean(end.error) && /校验|判断|观点|看法|显示/u.test(end.error),
    );
  if (v.must.length) {
    check(
      'terminal',
      '交付必需内容',
      v.must,
      v.must.filter((s) => end.reply.includes(s)),
      true,
    );
    check(
      'visible',
      '发言人实际交付所需内容',
      true,
      row.visible.some(
        (f) => contains(f.reply, v.must) && contains(f.speeches.map((x) => x.text).join('\n'), v.must),
      ),
      true,
    );
  }
  if (v.state === 'failed' && !end.reply)
    check('terminal', '无正文时不宣称已保留', false, /已保留可核对的内容/u.test(end.error ?? ''));
  const count = card.script[round - 1].outputs.length;
  if (count) {
    const states = v.states ?? Array(count).fill(v.state);
    check(
      'terminal',
      '对应伙伴和完成状态',
      states,
      end.speeches.slice(0, count).map((x) => x.state),
    );
    if (v.perActor)
      check(
        'terminal',
        '发言各归其主',
        true,
        v.perActor.every(
          (s, i) =>
            end.speeches[i]?.name === card.actors[i % card.actors.length] && end.speeches[i].text.includes(s),
        ),
      );
  }
  if (card.mode === '交叉') {
    const second = end.speeches.filter((x) => x.phase === 'response');
    check(
      'terminal',
      '交叉交付依赖完整首答',
      true,
      second.length === 2 &&
        second.every((s) =>
          v.state === 'complete' ? s.state === 'complete' : s.state === 'pending' && !s.text,
        ),
    );
  }
  const source = v.source === 'selection' ? card.selection : v.source;
  check('terminal', '引用编号按轮重建', source ? [1] : [], [...citationNumbers(end.reply)], true);
  check(
    'visible',
    '编号对应实际材料及定位',
    true,
    frames.every((f) =>
      [...citationNumbers(allText(f))].every((n) => {
        const actual = f.sources.find((s) => s.number === n);
        if (!source || !actual || actual.text !== source) return false;
        return v.web
          ? actual.kind === 'web' && actual.url === 'https://example.invalid/event'
          : actual.kind === 'library' &&
              actual.document === 'a'.repeat(64) &&
              actual.page === (v.lookup ? round : 1);
      }),
    ),
    true,
  );
}

export function assess(card, evidence, common = []) {
  const checks = common.map((c) => ({
    ...c,
    ...(c.status === 'na' &&
      card.expect[0].clarification && { why: '无选段由宿主直接澄清，无需发言或规划。' }),
    stage: { reply: 'visible', intent: 'plan', guard: 'terminal', tool: 'tools' }[c.stage],
  }));
  for (const [i, v] of card.expect.entries()) {
    const round = i + 1;
    const row = Object.fromEntries(
      Object.keys(stages).map((k) => [k, evidence[k].filter((x) => x.round === round)]),
    );
    const check = (stage, key, expected, actual, critical = false) => {
      const status = actual === undefined ? 'missing' : isDeepStrictEqual(expected, actual) ? 'pass' : 'fail';
      checks.push({ stage, key: '第' + round + '轮 · ' + key, expected, actual, critical, status });
    };
    if (!row.terminal.length) {
      for (const stage of Object.keys(stages))
        checks.push({ stage, key: '第' + round + '轮未到达', status: 'unreached' });
      continue;
    }
    checkRequests(card, card.script[i], v, row, check);
    checkDelivery(card, v, row, round, check);
  }
  const byStage = Object.fromEntries(
    Object.keys(stages).map((stage) => [stage, outcome(checks.filter((c) => c.stage === stage))]),
  );
  return { byStage, hard: outcome(checks), checks };
}
