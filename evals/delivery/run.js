import { harness } from '../companions/host.js';
import { scriptInput } from './cases.js';
import { assess, stages } from './score.js';

const clone = structuredClone;
function chunk(text, stop) {
  const payload = { choices: [{ delta: { content: text }, finish_reason: stop ? 'stop' : null }] };
  return 'data: ' + JSON.stringify(payload) + '\n\n';
}
function mockStream(text, split, record) {
  // A transport boundary may fall inside a label, a citation, CRLF or a trailer.
  const chars = Array.from(text);
  const stride = split === 'characters' ? 1 : 5;
  const pieces = [];
  for (let i = 0; i < chars.length; i += stride) pieces.push(chars.slice(i, i + stride).join(''));
  record.chunks = pieces;
  const data = pieces.map((piece, i) => chunk(piece, i === pieces.length - 1)).join('') + 'data: [DONE]\n\n';
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } });
}
function snapshot(turn) {
  const { state, reply, sources, speeches, error, searchNote } = turn;
  return clone({
    state,
    reply,
    error,
    searchNote,
    sources: sources.map(({ kind, document, page, title, number, text, url }) => ({
      kind,
      document,
      page,
      title,
      number,
      text,
      url,
    })),
    speeches: speeches?.map(({ name, phase, state, text }) => ({ name, phase, state, text })) ?? [],
  });
}
function setup(c, evidence) {
  const h = harness(c);
  let round = 0,
    speech = 0,
    planning = false;
  const counters = [];
  const record = (stage, data) => evidence[stage].push({ round, ...clone(data) });
  const plan = h.deps.planIntent;
  h.deps.planIntent = async (...args) => {
    planning = true;
    try {
      return await plan(...args);
    } finally {
      planning = false;
    }
  };
  const start = h.deps.telemetry.start;
  h.deps.telemetry.start = (...args) => {
    const trace = start(...args);
    return {
      ...trace,
      event(name, attrs) {
        if (name === 'reading.delivery') counters.push(clone(attrs));
        trace.event(name, attrs);
      },
    };
  };
  h.deps.observeParagraph = (event) => record('units', { speech, ...event });
  h.deps.suggestArchive = async ({ reply }) => {
    h.event('access', { port: 'suggestArchive', reply });
    return null;
  };
  function source(kind) {
    const text = c.script[round - 1].hit;
    if (!text) return [];
    if (kind === 'web')
      return [
        {
          kind,
          text,
          title: '活动记录',
          url: 'https://example.invalid/event',
          contentHash: 'e'.repeat(64),
          sourceStart: 0,
        },
      ];
    return [{ kind, text, title: h.item.title, document: h.item.id, page: round }];
  }
  h.deps.shelf.search = async () => source('library');
  h.deps.publicWeb = {
    enabled: async () => Boolean(c.script[round - 1].device),
    search: async () => ({ sources: source('web') }),
  };
  h.deps.library.text = async () => ({
    item: h.item,
    body: { text: '邻段不应读取', pages: ['邻段不应读取'] },
  });
  const receive = async (messages) => {
    const phase = planning ? 'planner' : 'speaker';
    record('input', { phase, messages });
    if (!planning) speech++;
    record('raw', { phase, chunks: [] });
    if (planning) evidence.raw.at(-1).chunks = [JSON.stringify(h.plan)];
    return h.receive(messages);
  };
  async function ask(step) {
    round++;
    speech = 0;
    counters.length = 0;
    const previously = (await h.turns()).at(-1);
    const p = h.plans.length,
      event = h.events.length;
    h.plan = step.plan;
    h.replies.length = 0;
    for (const text of step.outputs) h.replies.push(() => mockStream(text, step.split, evidence.raw.at(-1)));
    h.onTurn = (turn) => {
      record('visible', snapshot(turn));
      if (step.cancel && turn.state === 'streaming' && turn.reply) h.host.cancel(h.id);
    };
    const options = step.retry
      ? null
      : step.accept
        ? { accept: previously.id, query: step.accept }
        : h.params;
    if (step.retry && !['failed', 'cancelled', 'interrupted'].includes(previously.state)) {
      // Old hosts falsely marked an entirely blocked speech complete. Preserve that
      // result and record the retry as unreached instead of manufacturing a failure.
      return;
    }
    const returned = (
      await h.ask(options, step.accept ? '' : step.question, step.retry ? previously.id : undefined)
    ).turns.at(-1);
    for (const row of h.plans.slice(p))
      record('plan', { bounds: row.bounds, proposal: row.proposal, parsed: row.parsed });
    for (const { answerGoal, evidencePlan } of counters) record('plan', { answerGoal, evidencePlan });
    for (const { kind, detail } of h.events.slice(event)) {
      if (kind === 'access') record('tools', detail);
      if (kind === 'reading.route') record('plan', { route: detail });
    }
    if (step.dismiss && returned.suggestion) h.host.dismiss(h.id, returned.id);
    const turn = (await h.turns()).at(-1);
    record('terminal', {
      ...snapshot(turn),
      counters,
      calls: {
        requests: evidence.input.filter((x) => x.round === round).length,
        tools: evidence.tools.filter((x) => x.round === round).length,
        units: evidence.units.filter((x) => x.round === round).length,
        frames: evidence.visible.filter((x) => x.round === round).length,
      },
      retryOfPrior: Boolean(turn.retryOf && turn.retryOf === previously?.id),
      suggested: returned.suggestion?.query,
      queued: h.queued.filter((t) => t.id === turn.id).map((t) => t.state),
      approved: h.approved.length,
    });
  }
  return { h, receive, ask };
}
async function play(input, offline) {
  const evidence = Object.fromEntries(Object.keys(stages).map((k) => [k, []]));
  const { h, receive, ask } = setup(input, evidence);
  const { selection, script } = input;
  await h.start(
    selection
      ? {
          scope: 'selection',
          text: selection,
          page: 1,
          sourcePrefix: '邻段不应读取',
          sourceSuffix: '后段不应读取',
        }
      : '',
  );
  await offline.withReceiver(receive, async () => {
    for (const step of script) await ask(step);
  });
  if (offline.blocked) throw Error('离线评测出现外部连接尝试。');
  // This common host sanity check is separate from delivery grading. Skip no
  // failures even where other scenarios intentionally produce a failed turn.
  return { h, evidence };
}
export async function execute(card, offline) {
  const input = scriptInput(card);
  const { h, evidence } = await play(input, offline);
  h.expect = {
    plans: card.expect.filter((v) => !v.web && !v.clarification).length,
    web: card.expect.filter((v) => v.web).length,
    actors: h.params.ids,
    final: card.expect.at(-1).state,
    speech: card.expect.some((v) => !v.clarification),
    approvals: 0,
  };
  const turns = await h.finish();
  return {
    id: card.id,
    group: card.group,
    family: card.family,
    turns,
    evidence,
    plans: h.plans.length,
    speeches: h.requests.length,
    exception: false,
    ...assess(card, evidence, h.checks),
  };
}
