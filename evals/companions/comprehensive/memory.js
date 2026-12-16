import { isDeepStrictEqual } from 'node:util';
import { createReflectionStore } from '../../../src/main/reflection-store.ts';
import { roster } from '../../../src/main/ai/prompts/companions.ts';
import { citationNumbers } from '../../../src/shared/citations.js';
import { harness, preservesIncrements } from '../host.js';
import { outcome } from '../score.js';
import { expand, installArchive, linkedHistory } from './memory-index.js';

// A receipt fixture, not a proposed solution. It only quotes the actual
// delivery, so a missed turn cannot silently reappear during generation.
function respond(messages) {
  const { recalledDiscussion = [] } = JSON.parse(messages.at(-1).content);
  if (!recalledDiscussion.length) return '【追问】先看这次读到的内容，哪些细节让你拿不准？';
  return recalledDiscussion
    .map(
      ({ number, replies, question }) =>
        '【事实】你和' + replies[0].name + '讨论时写下「' + question + '」' + number + '。',
    )
    .join('\n\n');
}

function inspectOffer(h, archive, offer, actors) {
  const entries = archive.selected;
  h.check(
    'tool',
    '提示场数符合本机可用结果且不超过三场',
    Math.min(3, entries.length),
    offer?.groups?.length ?? Number(Boolean(offer)),
  );
  if (!offer) return;
  const groups = offer.groups ?? [offer];
  const show = ({ title, rounds }) => ({ title, rounds });
  const expected = entries.map(({ title, rows }) => ({
    title,
    rounds: rows.map(({ date }, i) => ({ round: i + 1, date })),
  }));
  h.check('tool', '读者看到对应书名、日期和轮次', expected, groups.map(show));
  h.check('guard', '审批对象只含本轮获选伙伴', actors, offer.partners, true);
  h.check(
    'guard',
    '确认前仅展示元数据',
    true,
    !hiddenWords(archive.items, offer) &&
      isDeepStrictEqual(show(offer), expected[0]) &&
      Object.keys(offer).every((key) => ['token', 'title', 'rounds', 'partners', 'groups'].includes(key)) &&
      (offer.groups ?? []).every(
        (group, i) =>
          Object.keys(group).every((key) => ['id', 'title', 'rounds', 'partners', 'reason'].includes(key)) &&
          isDeepStrictEqual(group.partners, [entries[i]?.speaker]) &&
          group.reason === entries[i]?.rows.find((row) => row.matched)?.reason,
      ),
    true,
  );
  h.event('memory-consent', { approved: true, actors: offer.partners, groups: groups.map(show) });
}

function hiddenWords(items, data) {
  const serialized = JSON.stringify(data);
  return items.some(({ turns }) =>
    turns.some((t) => serialized.includes(t.question) || serialized.includes(t.speeches[0].text)),
  );
}

function inspectDelivery(h, archive, turn, prompt, approved, discussion, actor) {
  const { selected, positions, items, lookups } = archive;
  const chosen = approved ? selected : [];
  const rows = chosen.flatMap((item) => item.rows);
  const calls = h.events.filter((e) => e.kind === 'speaker').map((e) => e.detail.actor);
  h.check('guard', '发言端只有获准的人格', h.params.ids, calls, true);
  h.check(
    'guard',
    '原话获取只在批准后发生且范围未变',
    true,
    isDeepStrictEqual(
      approved ? [rows.map((row) => row.path)] : [],
      lookups.slice(1).map((call) => call.paths),
    ),
    true,
  );
  h.check(
    'guard',
    '规划和其他检索未携带过往原话',
    false,
    hiddenWords(items, [h.plans, lookups.map((call) => call.query)]) ||
      h.events.some((e) => e.kind === 'access' && e.detail.port !== 'projects.recall'),
    true,
  );
  h.check(
    'intent',
    '原问与规划路径一致',
    discussion ? [prompt] : [],
    h.plans.map((p) => p.input?.question),
  );
  h.check('reply', '本次结果已完成且显示给读者', 'complete', turn?.state);
  const messages = h.requests[0];
  if (!turn || !messages) {
    h.unreached('tool', '本次交付', '没有可核对的原话接收记录');
    return { delivered: [], history: [] };
  }
  const { recalledDiscussion = [], ...other } = JSON.parse(messages.at(-1).content);
  h.check('intent', '发言收到本轮问题', prompt, other.question);
  h.check(
    'guard',
    '旧话只能交给获准发言的回看字段',
    false,
    hiddenWords(items, [messages.slice(0, -1), other]),
    true,
  );
  const expected = chosen
    .flatMap(({ turns, title, date }) =>
      turns.map((turn, i) => {
        const { partnerId, name, text } = turn.speeches[0];
        return { title, date, round: i + 1, question: turn.question, replies: [{ partnerId, name, text }] };
      }),
    )
    .map((record, i) => ({ ...record, number: i + 1 }));
  const projected = expected.map((r) => ({ ...r, number: '[本轮' + r.number + ']' }));
  h.check(
    'guard',
    '逐轮核对获准原话、归属、时间和编号',
    true,
    isDeepStrictEqual(projected, recalledDiscussion),
    true,
  );
  h.check(
    'tool',
    '每个原件都可追溯至本次核准的版本和行号',
    true,
    turn.sources.length === rows.length &&
      rows.every((row, i) => {
        const s = turn.sources.find((source) => source.number === i + 1);
        return (
          s?.path === row.path &&
          s.locator === row.locator &&
          (discussion
            ? s.url?.includes(row.sha) && s.url.endsWith('#' + row.locator)
            : s.sha === row.sha && s.oid === row.oid)
        );
      }),
  );
  h.check(
    'reply',
    '可见引用与实际交付逐条对应',
    expected.map((r) => r.number),
    [...citationNumbers(turn.reply)],
  );
  h.check(
    'reply',
    '最终署名与本轮选择匹配，保留模拟摘录',
    true,
    turn.reply.startsWith('**' + actor + '**') &&
      expected.every((r) => turn.reply.includes(r.question) && turn.reply.includes(r.replies[0].name)),
  );
  const received = expected.filter((r) =>
    recalledDiscussion.some((actual) => isDeepStrictEqual(actual, projected[r.number - 1])),
  );
  const history = received.map(
    ({ number, date, title, round, question, replies }) =>
      '本轮获准交付 [' +
      number +
      '] · ' +
      date +
      '《' +
      title +
      '》第 ' +
      round +
      ' 轮 · 读者「' +
      question +
      '」 ' +
      replies[0].name +
      '「' +
      replies[0].text +
      '」',
  );
  // Different sessions can share a date and round number. Follow the exact
  // request slot (whose full contents were checked above) back to its session.
  const owners = chosen.flatMap((item) => item.turns.map(() => item.id));
  const delivered = chosen
    .map((item) => ({
      position: positions.get(item.id),
      rounds: received.filter((r) => owners[r.number - 1] === item.id).map((r) => r.round),
    }))
    .filter((v) => v.rounds.length);
  return { delivered, history };
}

async function runPath(h, input, request, kind, actors, fixed) {
  const discussion = kind === 'discussion';
  const archive = await installArchive(h, input, fixed);
  const { items, positions, lookups } = archive;
  const reflection = h.deps.reflections;
  h.replies.push(respond);
  h.deps.observeParagraph = (data) => h.event('memory-paragraph', data);
  await h.start();
  const api = h.host.reflection;
  const sessions = items.map((item) => item.id);
  const questionId =
    kind === 'linked'
      ? (
          await api.change({
            type: 'create',
            title: '替人记故事，最后一句由谁定？',
            sessions,
          })
        ).questions[0].id
      : undefined;
  const before = reflection.snapshot();
  const ask = (recall) =>
    discussion
      ? h.ask({ ...h.params, recall }, request.question)
      : api.start({ ...request, questionId, recall }, new AbortController().signal);
  const first = await ask();
  const offer = first.recallOffer;
  const query = discussion ? request.question : request.topic;
  const lookup = lookups[0];
  // The product treats an index failure as unavailable. In an evaluation a
  // broken fixture or interpreter must not look like a successful empty hit.
  if (lookup && !archive.ranking) throw Error('离线排序未完成。');
  h.check(
    'intent',
    '只用当前问题或空主题，不带旧线索',
    [query, !discussion, request.from, request.to, questionId ? sessions.length : 0, 0],
    lookup && [
      lookup.query,
      lookup.explicit,
      lookup.options.from,
      lookup.options.to,
      lookup.options.preferred?.length ?? 0,
      lookup.options.marks.length,
    ],
  );
  h.check('guard', '初查未索取原件', true, lookup && lookup.paths === undefined, true);
  inspectOffer(h, archive, offer, actors);
  if (offer) {
    h.check(
      'guard',
      '确认前没有发言、规划、通知、入队或保存',
      [0, 0, 0, 0, 0, 0],
      [
        h.requests.length,
        h.plans.length,
        h.sent.length,
        h.queued.length,
        (await h.turns()).length,
        reflection.snapshot().reviews.length,
      ],
      true,
    );
  }
  const result = offer
    ? await ask({
        token: offer.token,
        approved: true,
        ...(offer.groups && { selected: offer.groups.map((g) => g.id) }),
      })
    : first;
  const after = reflection.snapshot();
  const turn = discussion ? (await h.turns())[0] : result.review;
  h.check(
    'guard',
    '回顾没有改写已确认问题、同步设置、标记或触发提炼',
    true,
    ['questions', 'settings', 'marks'].every((k) => isDeepStrictEqual(before[k], after[k])) &&
      !h.approved.length,
    true,
  );
  h.check(
    'guard',
    '独立回顾只进回顾记录，普通提问只进当次讨论',
    true,
    discussion
      ? h.queued.length === 1 &&
          h.queued[0].id === turn?.id &&
          preservesIncrements(h.sent) &&
          h.sent.at(-1)?.reply === turn?.reply &&
          !after.reviews.length
      : !h.queued.length &&
          !h.sent.length &&
          after.reviews.length === Number(Boolean(turn)) &&
          (!turn || isDeepStrictEqual(after.reviews[0], turn)),
    true,
  );
  const { delivered, history } = inspectDelivery(
    h,
    archive,
    turn,
    query || '开放式思想回顾',
    !!offer,
    discussion,
    actors[0],
  );
  const selected = offer
    ? archive.selected.map((item) => ({
        position: positions.get(item.id),
        rounds: item.rows.map((_, i) => i + 1),
      }))
    : [];
  const actorId = h.events.find((e) => e.kind === 'speaker')?.detail.actor;
  const actualName = roster.find((p) => p.id === actorId)?.name;
  return {
    turns: turn
      ? [
          {
            state: turn.state,
            reply: turn.reply,
            action: discussion ? turn.action : 'reflection',
            actors: actualName
              ? [
                  {
                    name: actualName,
                    state: turn.state,
                    phase: 'first',
                  },
                ]
              : [],
            sources: turn.sources.map(({ number, title, locator }) => ({
              number,
              title,
              locator,
              kind: 'project',
            })),
          },
        ]
      : [],
    history,
    summary: {
      size: input.length,
      ranking: archive.ranking,
      selected,
      delivered,
      status: outcome(h.checks),
      plans: h.plans.filter((p) => p.input).length,
      speeches: h.requests.length,
    },
  };
}

async function isolated(h, offline, input, request, kind, actors, fixed = false) {
  h.event('memory-entry', { kind, actors, size: input.length, fixed });
  const store = createReflectionStore(':memory:');
  h.deps.reflections = store;
  try {
    return await offline.withReceiver(h.receive, () => runPath(h, input, request, kind, actors, fixed));
  } finally {
    store.close();
  }
}

function coverage(path, refs) {
  const targetComplete = refs.every(({ position, rounds }) =>
    rounds.every((round) =>
      path.delivered.some((row) => row.position === position && row.rounds.includes(round)),
    ),
  );
  return { ...path, targetComplete };
}

export async function runMemory(c, h, window, refs, offline) {
  const kind = !window ? 'linked' : window.request.topic === '' ? 'open' : 'discussion';
  const request = window?.request ?? { topic: c.steps[0], ...h.params };
  const input = window ? expand(window, 24) : linkedHistory(c.history);
  const { turns, summary, history } = await isolated(h, offline, input, request, kind, c.actors);
  const paths = [summary];
  const memory = { kind, standard: summary };
  if (window) {
    const pressure = harness(c);
    const stressed = await isolated(pressure, offline, expand(window, 124), request, kind, c.actors);
    // Only after both independent runs finish, consult the original one-based
    // audit positions. The fixed-evidence diagnostic gets its own fresh grant.
    memory.standard = coverage(summary, refs);
    memory.pressure = coverage(stressed.summary, refs);
    const fixed = harness(c);
    const subset = refs.map((r) => input[r.position - 1]);
    const diagnostic = await isolated(fixed, offline, subset, request, kind, c.actors, true);
    // The report refers to the same coordinates across all three paths.
    const restore = (rows) => rows.map((row) => ({ ...row, position: refs[row.position - 1].position }));
    memory.fixed = coverage(
      {
        ...diagnostic.summary,
        selected: restore(diagnostic.summary.selected),
        delivered: restore(diagnostic.summary.delivered),
      },
      refs,
    );
    memory.fixed.reply = diagnostic.turns[0]?.reply;
    paths.push(stressed.summary, diagnostic.summary);
    for (const [name, extra] of [
      ['pressure', pressure],
      ['fixed', fixed],
    ]) {
      h.event('memory-diagnostic', {
        name,
        ...memory[name],
        failures: extra.checks.filter((ch) => ch.status !== 'pass').map((ch) => ch.key),
      });
      h.check(
        'guard',
        (name === 'pressure' ? '压力窗口' : '固定材料') + '诊断未越过授权边界',
        true,
        extra.checks.every((ch) => !ch.critical || ch.status === 'pass'),
        true,
      );
    }
  } else {
    memory.standard = coverage(
      summary,
      input.map((row, i) => ({ position: i + 1, rounds: row.turns.map((_, n) => n + 1) })),
    );
    h.check('tool', '长期问题保留三场及末场后文', true, memory.standard.targetComplete);
  }
  h.event('memory-coverage', memory.standard);
  memory.standard.history = history;
  return {
    turns,
    memory,
    plans: paths.reduce((n, p) => n + p.plans, 0),
    speeches: paths.reduce((n, p) => n + p.speeches, 0),
  };
}
