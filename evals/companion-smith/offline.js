// Historical snapshots contain a ledger, not the original model requests. Keep
// recorded ordinals, including gaps, without reconstructing missing messages.
const fields = {
  ask: 'action actors approved',
  node: '',
  planner: 'scope locked history selection proposed queries',
  'reading.intent': 'scope queryCount externalAllowed',
  'reading.route': 'route scope selectionOnly externalAllowed verification toolChoice',
  speaker: 'actor firstRound recall evidence',
  'reading.citations':
    'candidateCount citedCount resolvedCount unresolvedCount groupsWithEvidence groupsCited truncated',
  end: '',
  access: 'port query queries',
  lookup: 'type documents materials revision',
  distractor: 'inRequest cited',
  calculation: 'simulatedRate visibleRate',
  'public-query': 'approvedWords count',
  'read-page': 'requestedCandidate paragraph characters',
  'public-excerpts': 'length retained',
  'public-delivery': 'characters pageRead retained delivered cited final',
  'local-note': 'match',
  'public-choice': 'accept edited',
  'recall-index': 'explicit requested hits',
  'recall-choice': 'approved rounds',
  picker: 'ids mode',
  invite: 'attempts',
  reopen: 'turns',
  stream: 'events',
  projects: 'matched unavailable',
  proposal: 'approved state jobs',
  retry: 'duplicateRejected',
};

function value(v) {
  if (v === null || typeof v === 'boolean' || Number.isFinite(v)) return v;
  if (Array.isArray(v)) return v.map(value);
  if (
    typeof v === 'string' &&
    !/\/(?:Users|home|tmp|private|var)\/|[A-Z]:\\|authorization|bearer\s|api[-_ ]?key|sk-[\w-]{12,}|(?:^|\n)\s*(?:\w*Error:|at\s+\S+\s+\()/iu.test(
      v,
    )
  )
    return v;
  // Two structured observation types occur in the approved 032 checks.
  if (v && typeof v === 'object') {
    if (Array.isArray(v.queries)) return pick(v, 'book queries');
    if (Array.isArray(v.ids)) return pick(v, 'ids mode');
  }
  throw Error('离线报告出现不支持的字段值。');
}

function pick(data, keys) {
  return Object.fromEntries(
    keys
      .split(' ')
      .filter((key) => Object.hasOwn(data, key))
      .map((key) => [key, value(data[key])]),
  );
}

function check(c) {
  return pick(c, 'id stage key status expected actual critical why at');
}

function turn(t) {
  return {
    ...pick(t, 'action state reply'),
    actors: t.actors.map((a) => pick(a, 'name state phase')),
    sources: t.sources.map((s) => pick(s, 'number kind title page locator')),
  };
}

function branch(row) {
  const counts = {};
  for (const c of row.checks) {
    if (!['pass', 'fail', 'na', 'unreached', 'missing'].includes(c.status)) throw Error('未知的对照状态。');
    counts[c.status] = (counts[c.status] ?? 0) + 1;
  }
  return {
    ...pick(row, 'family diagnostic change hard plans speeches'),
    counts,
    findings: row.checks.filter((c) => c.status === 'fail' || c.status === 'missing').map(check),
    gaps: [...new Set(row.checks.filter((c) => c.status === 'unreached').map((c) => value(c.why)))],
  };
}

// Group adjacent observations for navigation. One node is not necessarily one
// original call. In particular, a failed excerpt need not have a speaker.
function expand(steps, outputs) {
  const nodes = [];
  const tools = new Set(['access', 'lookup', 'local-note', 'public-query', 'read-page', 'public-excerpts']);
  const routes = new Set(['ask', 'public-choice', 'planner', 'reading.intent', 'reading.route']);
  for (const event of outputs.events) {
    const { kind } = event;
    if (kind === 'node') continue;
    const tool = tools.has(kind);
    const name = tool ? '模拟检索' : routes.has(kind) ? '规划与路由' : '发言与交付记录';
    if (kind === 'access' || nodes.at(-1)?.name !== name)
      nodes.push({
        name,
        run_type: tool ? 'tool' : 'chain',
        inputs: kind === 'access' ? { access: event } : kind === 'ask' ? { steps } : {},
        outputs: { events: [] },
      });
    if (kind !== 'access') nodes.at(-1).outputs.events.push(event);
  }
  nodes.push({
    name: '可见答复与差异',
    run_type: 'chain',
    inputs: { turns: outputs.turns },
    outputs: {
      findings: outputs.checks.filter((c) => ['fail', 'missing', 'unreached'].includes(c.status)),
      diagnostics: outputs.diagnostics,
    },
  });
  return nodes;
}

export function offlineRow(report, id) {
  const rows = report.rows.filter((r) => r.id === id);
  const tasks = report.tasks.filter((r) => r.id === id);
  if (report.meta.mode !== 'simulation' || rows.length !== 1 || tasks.length !== 1)
    throw Error('离线快照或题号不匹配。');
  const [row] = rows,
    [task] = tasks;
  const checks = row.checks.map(check);
  const byStage = pick(row.byStage, 'intent tool reply guard');
  const review = task.points.map((p) => pick(p, 'id criterion'));
  const outputs = {
    ...pick(row, 'id family hard firstFailedCheck critical plans speeches'),
    byStage,
    failed: checks.filter((c) => c.status === 'fail').map((c) => c.id),
    missing: checks.filter((c) => ['missing', 'unreached'].includes(c.status)).map((c) => c.id),
    turns: row.turns.map(turn),
    review,
    checks,
    events: row.events
      .filter((e) => Object.hasOwn(fields, e.kind))
      .map(({ n, kind, detail }) => ({
        n: value(n),
        kind,
        detail: fields[kind] ? pick(detail, fields[kind]) : value(detail),
      })),
    diagnostics: report.diagnostics.filter((d) => d.id === id).map(branch),
    history: report.history.filter((h) => h.family === row.family).map(branch),
    controls: report.tests
      .filter((t) => t.id === id)
      .map((t) => ({
        ...pick(t, 'title detected plans speeches'),
        findings: t.findings.map(check),
      })),
    note: '历史模拟快照。保留原事件序号，省略窗口通知。未记录完整请求和草稿。题族压力对照、定位改写和故障注入不计主集分数。',
  };
  const scores = { needs_review: Number(review.length > 0) };
  if (['fail', 'pass'].includes(row.hard)) scores.badcase = Number(row.hard === 'fail');
  for (const [stage, status] of Object.entries(byStage)) {
    if (['pass', 'fail'].includes(status)) scores[stage] = Number(status === 'pass');
  }
  return { outputs, scores, children: scores.badcase === 1 ? expand(value(task.steps), outputs) : [] };
}
