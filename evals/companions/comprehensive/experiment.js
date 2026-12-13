import { metadata } from '../experiment.js';
import { grade, summarize, compare, makeReview } from '../score.js';
import { review } from '../review.js';
import { abilities, loadSuite, volumes, suiteHash, rules } from './dataset.js';
import { executeSuiteCase } from './run.js';
import { negativeControls } from './faults.js';

export function selectSuite(deck, options) {
  const { group, volume } = options;
  if (
    (volume !== undefined && !Object.hasOwn(volumes, volume)) ||
    (group !== undefined && (!/^[A-J]+$/u.test(group) || options.case !== undefined))
  )
    throw Error('筛选条件错误');
  const cards = deck.filter(
    (c) =>
      (!volume || c.volume === volume) &&
      (!group || group.includes(c.id[0])) &&
      (options.case === undefined || options.case === c.id),
  );
  if (!cards.length) throw Error('没有匹配题目');
  return cards;
}
function counts(rows) {
  const count = (status) => rows.filter((r) => r.hard === status).length;
  return {
    size: rows.length,
    pass: count('pass'),
    fail: count('fail'),
    unresolved: rows.filter((r) => !['pass', 'fail'].includes(r.hard)).length,
    critical: rows.filter((r) => r.critical.length).length,
  };
}
function measure(rows) {
  return {
    ...counts(rows),
    groups: Object.entries(abilities).flatMap(([key, [title, weight, assigned]]) => {
      const part = rows.filter((r) => r.id[0] === key);
      return part.length ? [{ key, title, weight, assigned, ...counts(part) }] : [];
    }),
  };
}
export function distribution(rows, deck, manual, tasks) {
  const all = measure(rows);
  const result = new Map(manual.results.map((p) => [p.id, p.status]));
  const families = [];
  for (const family of new Set(rows.map((r) => r.family))) {
    const parts = rows.filter((r) => r.family === family);
    const expected = deck.filter((c) => c.family === family).length;
    const complete = expected === parts.length;
    families.push({
      family,
      expected,
      ids: parts.map((r) => r.id),
      complete,
      pass: complete && parts.every((r) => r.hard === 'pass'),
    });
  }
  const progress = rows.map((row, i) => {
    const votes = tasks[i].points.map((p) => result.get(p.id));
    const conflict = votes.includes('fail') || row.hard === 'fail';
    const settled = row.hard === 'pass' && !row.textbook && votes.every((v) => v === 'pass');
    return { id: row.id, status: conflict ? 'fail' : settled ? 'pass' : 'pending' };
  });
  // A process-only index exercises the weight calculation. It never substitutes for a semantic score.
  const full =
    rows.length === 250 &&
    all.groups.every((g) => g.assigned === g.size) &&
    new Set(rows.map((r) => r.id)).size === 250;
  const processIndex =
    full &&
    !all.unresolved &&
    !rows.some((r) => r.exception || r.checks.some((c) => ['missing', 'unreached'].includes(c.status)))
      ? Number(all.groups.reduce((n, g) => n + (g.weight * g.pass) / g.assigned, 0).toFixed(2))
      : null;
  const coverage = [];
  for (const kind of ['discussion', 'open', 'linked']) {
    const set = rows.filter((r) => r.memory?.kind === kind);
    if (!set.length) continue;
    for (const branch of ['standard', 'pressure', 'fixed']) {
      const paths = set.map((r) => r.memory[branch]).filter(Boolean);
      if (paths.length)
        coverage.push({
          kind,
          branch,
          size: paths.length,
          complete: paths.filter((p) => p.targetComplete).length,
          pass: paths.filter((p) => p.status === 'pass').length,
          ranking: [...new Set(paths.map((p) => p.ranking).filter(Boolean))],
        });
    }
  }
  return {
    all,
    volumes: Object.fromEntries(
      Object.keys(volumes).map((k) => [k, measure(rows.filter((r) => r.volume === k))]),
    ),
    families,
    processIndex,
    score: null,
    progress,
    coverage,
    textbooks: rows.filter((r) => r.textbook).map((r) => r.id),
  };
}
export async function suiteExperiment(offline, options = {}, { baseline, forms = [] } = {}) {
  const deck = loadSuite(),
    cards = selectSuite(deck, options);
  const meta = { ...metadata(), dataset: suiteHash, suite: '040', rules };
  const rows = [];
  for (const card of cards) rows.push(grade(await executeSuiteCase(card, offline)));
  const summary = summarize(rows, (r) => r.family.startsWith('030-J'));
  summary.triples = summary.triples.filter((t) => t.ids.length === 3);
  const tests = cards.length === deck.length ? await negativeControls(cards, offline) : [];
  const tasks = rows.map((r, i) => {
    const card = cards[i];
    if (r.textbook) return makeReview(r, { ...card, setup: '仅合成教材替身，原书证据未复核。' + card.setup });
    const actual = r.memory?.standard.history;
    return makeReview(r, actual ? { ...card, history: [...card.history, ...actual] } : card);
  });
  const manual = review(tasks, forms);
  const suite = distribution(rows, deck, manual, tasks);
  const comparison = baseline
    ? compare(baseline, rows, { ...meta, ids: new Set(deck.map((c) => c.id)) })
    : undefined;
  const calls =
    summary.calls.planner + summary.calls.speaker + tests.reduce((n, r) => n + r.plans + r.speeches, 0);
  if (offline.blocked) throw Error('离线边界触发');
  const report = {
    meta: { ...meta, calls, blocked: offline.blocked },
    rows,
    summary,
    suite,
    manual,
    tasks,
    tests,
    comparison,
    history: [],
    diagnostics: [],
  };
  return { deck: cards, report };
}
