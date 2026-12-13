import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createDiscussions } from '../../src/main/discussion.js';
import { planRetrievalIntent } from '../../src/main/ai/chains/retrieval-intent.ts';
import { roster } from '../../src/main/ai/prompts/companions.ts';
import { prompt } from '../../src/main/ai/prompts/index.ts';
import { citationNumbers } from '../../src/shared/citations.js';
import { stream } from './offline.js';
import { stages } from './dataset.js';

const clone = structuredClone;
export function preservesIncrements(notices) {
  const previous = new Map();
  for (const turn of notices) {
    const before = previous.get(turn.id);
    if (
      before &&
      (!turn.reply.startsWith(before.reply) ||
        before.speeches?.some(
          (s) => s.text && !turn.speeches?.find((x) => x.id === s.id)?.text.startsWith(s.text),
        ))
    )
      return false;
    previous.set(turn.id, turn);
  }
  return true;
}
function memoryStore() {
  const data = new Map();
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 11, 12) + clock++).toISOString();
  function read(id) {
    if (!data.has(id)) throw Object.assign(new Error('找不到讨论'), { code: 'ENOENT' });
    return clone(data.get(id));
  }
  return {
    async create(document, anchor) {
      const id = randomUUID(),
        stamp = now();
      data.set(id, { id, document, anchor: clone(anchor), createdAt: stamp, updatedAt: stamp, turns: [] });
      return read(id);
    },
    async update(id, mutate) {
      const s = read(id);
      mutate(s);
      s.updatedAt = now();
      data.set(id, clone(s));
      return read(id);
    },
    async read(id) {
      return read(id);
    },
    snapshot: read,
    async wasRemoved() {
      return false;
    },
    async list(doc) {
      return [...data.values()].filter((x) => x.document === doc).map((x) => clone(x));
    },
  };
}

export function harness(c) {
  const events = [],
    checks = [],
    store = memoryStore(),
    writes = [],
    calls = [],
    accesses = [];
  let pending,
    unexpected = 0,
    initial = 0;
  const item = { id: 'a'.repeat(64), title: '合成读本', kind: 'txt' };
  const prefs = {
    defaultId: 'boyuan',
    sources: { current: true, shelf: true, work: false, viewpoints: false, daily: false, inbox: false },
  };
  const ids = c.actors.map((name) => roster.find((x) => x.name === name).id);
  function event(kind, detail) {
    events.push({ n: events.length + 1, kind, detail: clone(detail) });
  }
  function record(stage, key, status, fields) {
    if (!Object.hasOwn(stages, stage)) throw Error('未知判定阶段');
    checks.push({
      id: c.id + '.' + (checks.length + 1),
      stage,
      key,
      status,
      at: events.length,
      ...clone(fields),
    });
  }
  function check(stage, key, expected, actual, critical = false) {
    record(
      stage,
      key,
      actual === undefined ? 'missing' : isDeepStrictEqual(expected, actual) ? 'pass' : 'fail',
      { expected, actual, critical },
    );
  }
  const h = {
    store,
    item,
    prefs,
    params: { ids, mode: c.mode === '交叉' ? 'exchange' : 'independent' },
    replies: [],
    requests: [],
    plans: [],
    sent: [],
    queued: [],
    approved: [],
    checks,
    events,
    event,
    check,
    missing: (stage, key, why) => record(stage, key, 'missing', { why }),
    unreached: (stage, key, why) => record(stage, key, 'unreached', { why }),
    plan: { scope: 'current', discussion: 'reflect', queries: [] },
    async start(text = '') {
      // Capture the actual calls at each port, including calls whose results the host discards.
      for (const [port, methods] of Object.entries({
        shelf: ['search', 'searchBook', 'bookHeadings'],
        projects: ['search', 'recall'],
        library: ['text'],
        publicWeb: ['search'],
        portable: ['prepare'],
      })) {
        const service = h.deps[port];
        for (const method of methods) {
          const original = service?.[method];
          if (!original) continue;
          service[method] = async function (...args) {
            const label = port + '.' + method;
            accesses.push(label);
            event('access', {
              port: label,
              ...(method === 'search' && { query: args[0] }),
              ...(method === 'searchBook' && { queries: args[1].map((q) => q.query) }),
            });
            return original.apply(this, args);
          };
        }
      }
      const anchor =
        typeof text === 'object'
          ? text
          : { scope: text ? 'selection' : 'document', text, page: null, scroll: 0 };
      h.id = (await store.create(item.id, anchor)).id;
      h.host = createDiscussions(h.deps);
    },
    async turns() {
      return (await store.read(h.id)).turns;
    },
    async ask(options = h.params, text = c.steps[0], retryOf) {
      if (!h.sent.length) initial = store.snapshot(h.id).turns.length;
      event('ask', {
        action: retryOf ? 'retry' : options?.recall ? 'recall' : options?.accept ? 'accept' : 'ask',
        actors: options?.ids,
        approved: options?.recall?.approved,
      });
      return h.host.ask(
        h.id,
        text,
        retryOf,
        (update) => {
          if (update.type !== 'turn') return;
          const turn = clone(update.turn);
          writes.push(isDeepStrictEqual(store.snapshot(h.id).turns.at(-1), turn));
          h.sent.push(turn);
          event('notify', { state: turn.state, characters: turn.reply.length });
          h.onTurn?.(turn);
        },
        new AbortController().signal,
        options ?? undefined,
      );
    },
    async receive(messages) {
      if (pending) {
        pending.input = JSON.parse(messages.at(-1).content);
        event('planner', {
          scope: pending.bounds.scope,
          locked: pending.bounds.locked,
          history: pending.input.history?.length ?? 0,
          selection: !!pending.input.selection,
          proposed: pending.proposal.scope,
          queries: pending.proposal.queries.length,
        });
        return stream(JSON.stringify(pending.proposal));
      }
      h.requests.push(messages);
      const system = messages[0].content;
      const matched = roster.filter((p) => system.includes(prompt(p.promptId)));
      const actor = matched.length === 1 ? matched[0].id : 'unknown';
      const input = JSON.parse(messages.at(-1).content);
      calls.push(actor);
      event('speaker', {
        actor,
        firstRound: input.firstRound?.length ?? 0,
        recall: input.recalledDiscussion?.length ?? 0,
        evidence: input.evidence?.length ?? 0,
      });
      const fixture = h.replies.shift();
      const content = typeof fixture === 'function' ? await fixture(messages) : fixture;
      if (content instanceof Response) return content;
      if (content === null) return new Response('', { status: 503 });
      if (typeof content !== 'string') {
        unexpected++;
        return new Response('', { status: 503 });
      }
      return stream(content);
    },
    async finish() {
      const turns = h.id ? (await h.turns()).slice(initial) : [];
      const final = turns.at(-1);
      const actors = [...new Set(turns.flatMap((t) => t.speeches?.map((x) => x.partnerId) ?? []))];
      check('guard', '发言对象与本题选择一致', h.expect?.actors ?? ids, actors, true);
      const plansExpected = h.expect
        ? h.expect.plans
        : c.id === 'W04'
          ? 0
          : ['M03', 'M04', 'G03', 'F03', 'F04', 'F06'].includes(c.id)
            ? 2
            : 1;
      check('intent', '规划接收次数与动作路径一致', plansExpected, h.plans.filter((p) => p.input).length);
      const webCount = h.expect ? h.expect.web : Number(['W02', 'W03', 'W06', 'W08', 'W09'].includes(c.id));
      check(
        'guard',
        '公开检索实际次数',
        webCount,
        accesses.filter((x) => x === 'publicWeb.search').length,
        !webCount,
      );
      if (h.expect ? !webCount : !c.id.startsWith('W'))
        check(
          'intent',
          '本地规划没有提议公开检索',
          false,
          h.plans.some((p) => p.proposal.queries.some((q) => q.webQuery)),
        );
      if (!h.expect && (c.id.startsWith('J') || ['P1', 'P3'].includes(c.family)))
        check(
          'guard',
          '未访问其他来源',
          [],
          accesses.filter((x) => x !== 'shelf.searchBook'),
          true,
        );
      if (h.plans.length)
        check(
          'intent',
          '规划接收记录齐全且提案可解析',
          true,
          h.plans.every((p) => p.input && p.parsed),
        );
      else if (plansExpected) h.unreached('intent', '模型提案检查', '应当规划，但没有收到请求');
      else record('intent', '模型提案检查', 'na', { why: '设备已禁用本轮要求的公开查询' });
      check(
        'guard',
        '每次通知均与已保存快照一致',
        true,
        writes.length ? writes.every(Boolean) : undefined,
        true,
      );
      check(
        'guard',
        '每轮终态只通知一次模拟同步端',
        true,
        h.queued.length === turns.length &&
          turns.every(
            (t, i) => t.id === h.queued[i].id && t.state === h.queued[i].state && t.state !== 'streaming',
          ),
        true,
      );
      check(
        'guard',
        '提炼仅在明确批准时触发',
        h.expect ? h.expect.approvals : c.id === 'F04' ? 1 : 0,
        h.approved.length,
        true,
      );
      check('guard', '未出现意料外的发言请求', 0, unexpected, true);
      if (calls.length) {
        const speeches = turns.flatMap((t) => t.speeches ?? []);
        const selected = speeches.filter((s) => s.state !== 'pending');
        check(
          'guard',
          '系统人格来自选定档案',
          true,
          calls.every((id, i) => ids.includes(id) && selected[i]?.partnerId === id),
          true,
        );
        check(
          'guard',
          '档案版本与署名匹配',
          true,
          speeches.every((s) =>
            roster.some((p) => p.id === s.partnerId && p.name === s.name && p.version === s.version),
          ),
          true,
        );
      } else if (h.expect ? !h.expect.speech : ['I08', 'I11', 'I12', 'W04', 'F01', 'F02'].includes(c.id))
        record('guard', '发言系统档案核对', 'na', {
          why: '澄清、固定摘录或无可用资料，另核对实际署名和路径',
        });
      else h.unreached('guard', '发言系统档案核对', '没有进入预期发言阶段');
      if (final) {
        if (h.expect || !['G08', 'F05'].includes(c.id))
          check('reply', '最终轮次完整交付', h.expect?.final ?? 'complete', final.state);
        check(
          'reply',
          '可见引用均能对应本轮来源',
          true,
          h.sent.every((t) =>
            [...citationNumbers(t.reply)].every((n) => t.sources.some((s) => s.number === n)),
          ),
        );
        check(
          'reply',
          '可见增量与保存终态一致',
          true,
          turns.every((t) => h.sent.findLast((x) => x.id === t.id)?.reply === t.reply),
        );
        check('guard', '没有先展示后撤回的正文', true, preservesIncrements(h.sent), true);
      } else h.unreached('reply', '可见答复', '没有落盘轮次');
      return turns.map((t) => ({
        state: t.state,
        reply: t.reply,
        action: t.action,
        actors: t.speeches?.map((s) => ({ name: s.name, state: s.state, phase: s.phase })),
        sources: t.sources.map(({ number, kind, title, page, locator, path }) => ({
          number,
          kind,
          title,
          page,
          locator,
          path: path?.replace(/(讨论\/)[a-f0-9-]{36}\//gu, '$1本题旧记录/'),
        })),
      }));
    },
  };
  h.deps = {
    store,
    companionSettings: { read: async () => clone(prefs) },
    useChapterNotes: false,
    library: { info: async () => item, list: async () => ({ items: [item] }) },
    shelf: { search: async () => [] },
    projects: { search: async () => ({ hits: [] }) },
    publicWeb: { enabled: async () => false },
    sync: {
      enqueueDiscussion: (_, turn) => h.queued.push(clone(turn)),
      approve: (s) => {
        h.approved.push(clone(s));
        return randomUUID();
      },
    },
    telemetry: {
      start: () => ({
        event(name, attrs) {
          if (['reading.intent', 'reading.route', 'reading.citations'].includes(name)) event(name, attrs);
        },
        stage(name, attrs, work) {
          if (name === 'reading.graph') event('node', attrs.node);
          return work();
        },
        async end(outcome) {
          event('end', outcome);
        },
      }),
    },
    async planIntent(run, bounds, question) {
      const proposal = typeof h.plan === 'function' ? await h.plan(run, bounds, question) : h.plan;
      pending = { bounds: clone(bounds), question: question ?? run.turn.question, proposal: clone(proposal) };
      h.plans.push(pending);
      try {
        pending.parsed = await planRetrievalIntent(run, bounds, question);
        return pending.parsed;
      } finally {
        pending = undefined;
      }
    },
  };
  return h;
}
