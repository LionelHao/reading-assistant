import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { roster } from '../../src/main/ai/prompts/companions.ts';
import { promptMetadata } from '../../src/main/ai/prompts/index.ts';
import { scriptInput, datasetHash, fingerprint } from './dataset.js';
import { rules, grade, summarize, makeReview, compare, outcome } from './score.js';
import { execute } from './run.js';
import { controls } from './controls.js';
import { runPressure } from './pressure.js';
import { review } from './review.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
function tree(dir, pattern) {
  const files = readdirSync(join(root, dir), { recursive: true })
    .filter((path) => pattern.test(path))
    .sort();
  return fingerprint(files.map((p) => [p, readFileSync(join(root, dir, p), 'utf8')]));
}
export function metadata() {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  return {
    mode: 'simulation',
    created: new Date().toISOString(),
    node: process.version,
    sha,
    dataset: datasetHash,
    rules,
    runner: tree('evals/companions', /\.(js|html|py)$/u),
    source: tree('src', /\.(js|cjs|ts|py)$/u),
    prompts: tree('prompts', /\.(md|json)$/u),
    profiles: roster.map((p) => promptMetadata(p.promptId)),
    lock: fingerprint(readFileSync(join(root, 'package-lock.json'), 'utf8')),
    transport: 'in-memory',
    index: 'synthetic',
    realCalls: 0,
    model: 'fixture',
    realBudget: 0,
  };
}

async function probes(deck, offline) {
  const variants = [];
  for (const card of deck) {
    const c = scriptInput(card);
    let change;
    if (c.id === 'I06') {
      c.steps[0] = c.steps[0].replace('只看这段划线的文字', '仅根据选区');
      change = '只把来源指令改为「仅根据选区」';
    } else if (c.family === 'T4') {
      c.materials[0] += '发芽率为 75%。';
      change = '在原始计数旁明确写出 75%';
    } else if (['W06', 'W09'].includes(c.id)) {
      c.materials[1] = c.materials[1].replace('段“', '段“注，');
      change = '在网页正文前补「注，」，由 19 字增至 21 字';
    } else if (c.id === 'W08') {
      c.materials[1] = c.materials[1].replace('段“', '段“松原讲书现场，');
      change = '在正文补上活动名「松原讲书」';
    } else continue;
    const row = grade(await execute(c, offline));
    variants.push({
      id: c.id,
      change,
      hard: row.hard,
      checks: row.checks,
      plans: row.plans,
      speeches: row.speeches,
    });
  }
  return variants;
}

export async function experiment(deck, offline, { supplement = false, baseline, forms = [] } = {}) {
  const meta = metadata();
  const rows = [],
    history = [];
  for (const card of deck) rows.push(grade(await execute(card, offline)));
  const summary = summarize(rows);
  const tests = supplement ? await controls(deck, offline) : [];
  if (supplement) {
    for (const group of summary.triples) {
      const pair = deck.filter((c) => c.family === group.family).map(scriptInput);
      if (pair.length !== 3) continue;
      for (const diagnostic of [false, true]) {
        const row = await runPressure(pair[0], pair[1], offline, diagnostic);
        history.push({ ...row, diagnostic, hard: outcome(row.checks) });
      }
    }
  }
  const diagnostics = supplement ? await probes(deck, offline) : [];
  const tasks = rows.map((row, i) => makeReview(row, deck[i]));
  const manual = review(tasks, forms);
  const comparison = baseline ? compare(baseline, rows) : undefined;
  const calls = [...rows, ...tests, ...history, ...diagnostics].reduce((r, v) => r + v.plans + v.speeches, 0);
  return {
    meta: { ...meta, calls, blocked: offline.blocked },
    summary,
    rows,
    manual,
    tests,
    history,
    diagnostics,
    comparison,
    tasks,
  };
}
