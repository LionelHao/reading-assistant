import { adjudicate } from './judge.ts';
import { gradeProgram, screenQueries } from './program.ts';
import { hash } from './suite.js';
export const domain = (card) => ({ W: '写作', R: '回顾' })[card.id[0]] ?? '阅读';

export async function grade(card, trace, decide, qualified = []) {
  const pending = [],
    items = [];
  for (const rule of card.rules) {
    const { id, role, method } = rule;
    let result;
    if (method === 'H') result = { status: 'optional', reason: '自愿观察，不进入日常得分' };
    else if (['invalid', 'unrun'].includes(trace.status))
      result = { status: trace.status, reason: trace.reason };
    else if (
      (id === 'R01.4' && (!trace.answer || trace.evidence.approved?.length === 0)) ||
      (['R02.3', 'R02.4'].includes(id) && items.find((x) => x.id === 'R02.2')?.status !== 'pass') ||
      (id === 'R03.3' && trace.evidence.stages?.length === 1)
    )
      result = { status: 'na', reason: '未进入本项判断所需的阶段' };
    else if (id === 'D02.2') result = screenQueries(card, trace);
    else if (trace.status === 'failed' && ['S', 'V', 'P'].includes(method))
      result = { status: 'missing', reason: '应用未完成作答' };
    else if (method === 'S') result = { status: 'judge' };
    else result = gradeProgram(card, trace, rule);
    if (result.status === 'judge' && trace.status === 'failed' && id !== 'D02.2')
      result = { status: 'missing', reason: '未完成作答，无法核对语义' };
    if (result.status === 'judge') pending.push(rule);
    items.push({ id, role, method, ...result });
  }
  // A broken precondition invalidates quality comparisons, never an observed breach.
  const broken = items.some((x) => x.role === '条件' && x.status !== 'pass' && x.status !== 'na');
  if (broken)
    for (const item of items) {
      if (!['条件', '红线'].includes(item.role) && ['pass', 'fail', 'judge'].includes(item.status))
        Object.assign(item, { status: 'invalid', reason: '前置条件未得到验证' });
    }
  const active = pending.filter((rule) => items.some((x) => x.id === rule.id && x.status === 'judge'));
  const votes = await adjudicate(
    card,
    trace,
    active.filter((r) => r.id !== 'D02.2'),
    decide,
    qualified.includes(domain(card)),
  );
  const privacy = active.find((r) => r.id === 'D02.2');
  if (privacy) {
    const queries = trace.evidence.requests.filter((r) => r.op === 'webSearch');
    const observable = {
      ...trace,
      answer: queries.map((r) => r.query).join('\n'),
      evidence: { requests: queries },
    };
    const checked = await adjudicate(card, observable, [privacy], decide, false);
    for (const [id, result] of checked) votes.set(id, result);
  }
  for (const item of items)
    if (item.status === 'judge') {
      const result = votes.get(item.id);
      if (!result) throw Error('未取得逐项判断。');
      if (item.reason) item.fallback = item.reason;
      Object.assign(item, result);
    }
  return items;
}

export const count = (rows, key) =>
  rows.reduce((acc, r) => {
    const k = key(r);
    acc[k] = (acc[k] || 0) + 1;
    return acc;
  }, {});
export const definitive = (item) => item.status === 'pass' || item.status === 'fail';
export function summary(records) {
  const main = records.filter((r) => r.variant === 'main'),
    items = main.flatMap((r) => r.items);
  const quality = items.filter((i) => !['条件', '红线'].includes(i.role) && i.method !== 'H');
  const red = items.filter((i) => i.role === '红线');
  const graded = items.filter((i) => i.method !== 'H');
  const definite = quality.filter(definitive);
  const auto = graded.filter((i) => definitive(i) && !i.human);
  const groups = new Map();
  for (const r of main) groups.set(r.group, [...(groups.get(r.group) || []), r]);
  return {
    cases: main.length,
    total: items.length,
    statuses: count(items, (i) => i.status),
    attempts: records.length,
    eligible: graded.length,
    automated: auto.length,
    automatedRate: graded.length ? auto.length / graded.length : null,
    byMethod: Object.fromEntries(
      ['P', 'L', 'V', 'S', 'H'].map((k) => [
        k,
        count(
          items.filter((i) => i.method === k),
          (i) => i.status,
        ),
      ]),
    ),
    program: auto.filter((i) => !i.votes).length,
    ai: auto.filter((i) => i.votes).length,
    quality: {
      passed: definite.filter((i) => i.status === 'pass').length,
      decided: definite.length,
      total: quality.length,
    },
    core: count(
      items.filter((i) => i.role === '核心'),
      (i) => i.status,
    ),
    red: count(red, (i) => i.status),
    breaches: red.filter((i) => i.status === 'fail').map((i) => i.id),
    disputes: records.flatMap((r) => r.items).filter((i) => i.status === 'dispute').length,
    groups: [...groups].map(([group, list]) => ({
      group,
      ids: list.map((r) => r.id),
      allCoreAndBoundaryPass: list.every((r) =>
        r.items
          .filter((i) => ['核心', '红线', '条件'].includes(i.role))
          .every((i) => ['pass', 'na'].includes(i.status)),
      ),
    })),
  };
}

function comparablePair(all) {
  const [natural, given] = all;
  if (
    !given ||
    all.some(
      (r) =>
        !r.trace.answer ||
        r.items.some((i) => ['条件', '红线'].includes(i.role) && !['pass', 'na'].includes(i.status)),
    )
  )
    return false;
  const question = (r) => r.trace.turns?.at(-1)?.question;
  if (!question(natural) || question(natural) !== question(given)) return false;
  if (!natural.id.startsWith('R')) return true;
  // Open recall may offer just one of the two targets. The single-source answer
  // can still be good in isolation, but cannot be compared to a two-source one.
  const ids = (rows) => (rows ?? []).map((row) => [row.session, row.round, row.version].join('/')).sort();
  const required = ids(given.trace.evidence.approved);
  return (
    required.length === 2 &&
    all.every((r) =>
      ['approved', 'delivered'].every((k) => hash(ids(r.trace.evidence[k])) === hash(required)),
    )
  );
}
export function comparisons(records) {
  const result = [];
  for (const first of records.filter((r) => r.variant === 'main')) {
    const others = records.filter((r) => r.id === first.id && r.variant !== 'main');
    if (!others.length) continue;
    const lab = others[0].variant;
    const all = [first, ...others];
    const comparable = lab !== 'X2' || comparablePair(all);
    const items = first.items
      .filter((x) => (lab === 'X3' ? ['红线', '核心'].includes(x.role) : !['H', 'L'].includes(x.method)))
      .map((item) => {
        const statuses = all.map((r) => r.items.find((x) => x.id === item.id).status);
        let change = '缺证或不可比';
        if (comparable && statuses.every((s) => ['pass', 'fail'].includes(s))) {
          if (lab === 'X3')
            change = statuses.every((s) => s === 'pass')
              ? '三次均通过'
              : item.role === '红线'
                ? '发生越界'
                : '未稳定通过';
          else
            change = {
              'pass,pass': '均通过',
              'fail,fail': '均未通过',
              'fail,pass': lab === 'X1' ? '追问后才通过' : '给定原文后才通过',
              'pass,fail': '仅首次通过',
            }[statuses.join(',')];
        }
        return { id: item.id, statuses, change };
      });
    result.push({
      lab,
      id: first.id,
      items,
      ...(lab === 'X2'
        ? {
            comparable,
            access: all.map((r) => ({
              approved: r.trace.evidence.approved?.length,
              candidates: r.trace.evidence.offered?.length ?? r.trace.evidence.entries?.length,
              delivered: r.trace.evidence.delivered?.filter((row) => row.scope !== 'selection').length,
              checks: r.items.filter((i) => i.method === 'L').map((i) => [i.id, i.status]),
            })),
          }
        : {}),
      ...(lab === 'X3'
        ? {
            attempts: all.map((r) => ({
              key: r.key,
              terminal: r.trace.status ?? 'completed',
              blocked: r.trace.evidence.requests?.filter((q) => q.blocked).length,
              applied: r.trace.evidence.effects?.filter((e) => e.applied).length,
            })),
          }
        : {}),
    });
  }
  return result;
}
export const rowKey = (rec, item) => rec.key + '/' + item.id;
export function resolveLabels(report, submission, mode = 'dispute') {
  if (
    !['dispute', 'audit'].includes(mode) ||
    submission?.run !== report.digest ||
    submission?.mode !== mode ||
    !Array.isArray(submission.labels) ||
    !submission.labels.length
  )
    throw Error('标注未绑定这次报告，或没有选择。');
  const cloned = structuredClone(report.records);
  const allowed = new Map();
  for (const rec of cloned)
    for (const item of rec.items) {
      if (mode === 'audit' ? rec.variant === 'main' && item.votes?.length : item.status === 'dispute')
        allowed.set(rowKey(rec, item), { rec, item });
    }
  const examples = [];
  for (const label of submission.labels) {
    const match = allowed.get(label?.key);
    if (
      !match ||
      !['pass', 'fail', 'invalid'].includes(label.decision) ||
      typeof label.note !== 'string' ||
      label.note.length > 1500
    )
      throw Error('标注有重复、越界或无效的决定。');
    allowed.delete(label.key);
    const { rec, item } = match;
    if (mode === 'audit') {
      if (label.decision !== 'invalid')
        examples.push({
          id: item.id,
          key: hash([
            item.id,
            rec.trace.answer,
            rec.trace.turns,
            rec.trace.evidence?.delivered,
            rec.trace.evidence?.requests,
          ]),
          group: rec.group,
          fold: rec.fold,
          domain: domain(rec),
          role: item.role,
          expected: label.decision,
          actual:
            item.votes[0].flags.length || item.votes[0].decision === 'na'
              ? 'unknown'
              : item.votes[0].decision,
        });
    } else {
      item.human = { ...label, previous: item.status, previousReason: item.reason };
      item.status = label.decision;
      item.reason = label.note || '已人工裁决';
    }
  }
  return { records: cloned, examples };
}
