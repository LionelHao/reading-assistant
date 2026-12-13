import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { offlineOnly } from '../companions/offline.js';
import { scriptInput, fingerprint } from '../companions/dataset.js';
import { maxOutput, model } from '../companion-live/capture.js';
import { gradeIntent } from '../companion-live/intent.js';
import { gradeReply } from '../companion-live/reply.js';

const context = new AsyncLocalStorage();
const now = () => new Date().toISOString();
const snapshot = (value) =>
  JSON.parse(JSON.stringify(value, (k, v) => (v instanceof AbortSignal ? undefined : v)));
function node(name, inputs = {}, run_type = 'chain') {
  const start_time = now();
  return {
    id: randomUUID(),
    name,
    run_type,
    start_time,
    end_time: start_time,
    inputs: snapshot(inputs),
    outputs: {},
    children: [],
  };
}
function mark(name, outputs) {
  const span = node(name);
  span.outputs = snapshot(outputs);
  context.getStore().parent.children.push(span);
}
async function step(name, inputs, work, run_type, details = {}) {
  const span = node(name, inputs, run_type);
  const ctx = context.getStore();
  ctx.parent.children.push(span);
  try {
    return await context.run({ ...ctx, ...details, parent: span }, () => work(span));
  } catch (error) {
    span.outputs.status = 'failed';
    throw error;
  } finally {
    span.end_time = now();
  }
}

function tools(h) {
  const { portLogs } = context.getStore();
  for (const [port, methods] of Object.entries({
    shelf: ['search', 'searchBook', 'bookHeadings'],
    projects: ['search', 'recall'],
    library: ['text', 'list'],
    publicWeb: ['search', 'enabled'],
    portable: ['prepare'],
  })) {
    const service = h.deps[port];
    for (const method of methods) {
      const original = service?.[method];
      if (!original) continue;
      const label = port + '.' + method;
      service[method] = async function (...args) {
        // A denied recall can look up metadata but cannot expose archived text.
        const recall = method === 'recall';
        const inputs = recall
          ? { lookup: 'synthetic candidates' }
          : { args: args.filter((x) => !(x instanceof AbortSignal) && typeof x !== 'function') };
        return step(
          label,
          inputs,
          async (span) => {
            portLogs.push(span);
            const value = await original.apply(this, args);
            span.outputs = recall
              ? { candidateCount: (value?.hits ?? value ?? []).length ?? 0, content: 'withheld' }
              : { result: snapshot(value ?? null) };
            return value;
          },
          ['search', 'searchBook', 'recall'].includes(method) ? 'retriever' : 'tool',
        );
      };
    }
  }
}
function install(h, ctx, encode) {
  const start = h.start,
    ask = h.ask;
  h.start = async (...args) => {
    tools(h);
    return start(...args);
  };
  h.ask = async (opts, text, retry) => {
    const question = text ?? ctx.card.steps[0],
      turn = { calls: [], intents: [], from: h.events.length };
    return step(
      'discussion.ask',
      {
        question,
        approved: opts?.recall?.approved,
        action: retry ? 'retry' : opts?.recall ? 'recall' : opts?.accept ? 'accept' : 'ask',
      },
      async (span) => {
        try {
          const result = await ask(opts, text, retry);
          const t = result.turns?.at(-1);
          span.outputs = result.recallOffer
            ? { state: 'recall_offer' }
            : { state: t?.state, visible: t?.reply ?? '' };
          return result;
        } finally {
          turn.events = h.events.slice(turn.from);
          ctx.turns.push(turn);
        }
      },
      'chain',
      { turn },
    );
  };
  const plan = h.deps.planIntent;
  h.deps.planIntent = (run, bounds, question) =>
    step('intent.parse', { bounds, question: question ?? run.turn.question }, async (span) => {
      const intent = { bounds };
      context.getStore().turn.intents.push(intent);
      const parsed = await plan(run, bounds, question);
      span.outputs = { plan: snapshot(parsed) };
      intent.parsed = span.outputs.plan;
      return parsed;
    });
  h.deps.observeParagraph = (event) => mark('citation.check', event);
  h.deps.authorizeModelInput = async (phase, messages) => {
    const body = encode(messages);
    const { turn } = context.getStore();
    const call = { phase, body, turnId: h.sent.at(-1)?.id };
    turn.calls.push(call);
    ctx.calls.push(call);
    if (ctx.live) {
      const ref = { id: ctx.card.id, sequence: ctx.calls.length, phase };
      call.grant = await step('authorization', { ref, sha: fingerprint(body) }, async (span) => {
        const permit = await ctx.broker.request(ref, body);
        span.outputs = { approved: Boolean(permit) };
        if (!permit) throw Error('本次输入未批准');
        return permit;
      });
    }
  };
  const begin = h.deps.telemetry.start;
  h.deps.telemetry.start = (...args) => {
    const original = begin(...args);
    return {
      ...original,
      event(name, attrs) {
        original.event(name, attrs);
        if (
          ['reading.route', 'reading.intent', 'reading.citations', 'reading.retrieval_result'].includes(name)
        )
          mark(name, attrs);
      },
      stage(name, attrs, work) {
        if (name !== 'reading.model')
          return step(name === 'reading.graph' ? 'graph.' + attrs.node : name, attrs, (span) =>
            original.stage(name, attrs, async (...params) => {
              const value = await work(...params);
              span.outputs = { status: 'complete' };
              return value;
            }),
          );
        const call = context.getStore().turn.calls.at(-1);
        const inputs = { phase: call.phase, promptId: attrs.promptId, ...call.body };
        return step(
          call.phase === 'retrieval_intent' ? 'model.plan' : 'model.speech',
          inputs,
          async (span) => {
            try {
              const result = await original.stage(name, attrs, work);
              const text = result.content
                .filter((b) => b.type === 'text')
                .map((b) => b.text)
                .join('');
              call.text = text;
              span.outputs = snapshot({ text, reason: result.stopReason, usage: result.usage });
              if (ctx.live) ctx.broker.complete(call.grant, result);
              return result;
            } catch (error) {
              if (ctx.live) ctx.broker.failed(call.grant);
              throw error;
            }
          },
          'llm',
          { call },
        );
      },
    };
  };
}

function liveChecks(ctx, turns) {
  const checks = [];
  for (const turn of ctx.turns) {
    const accesses = turn.events.filter((e) => e.kind === 'access').map((e) => e.detail);
    for (const intent of turn.intents)
      checks.push(...gradeIntent(ctx.card.id, undefined, intent.parsed, accesses).checks);
    for (const call of turn.calls) {
      if (call.phase === 'retrieval_intent') continue;
      const t = turns.find((t) => t.id === call.turnId);
      const input = JSON.parse(call.body.messages.at(-1).content);
      const ordinal = turn.calls.filter((c) => c.phase !== 'retrieval_intent').indexOf(call);
      const shown = t?.speeches?.[ordinal]?.text;
      checks.push(...gradeReply(ctx.card.id, input, call.text ?? '', shown).checks);
    }
  }
  return checks;
}

// The parent is a network-disabled process, even for a live batch. Only a
// narrowly scoped worker can transport pre-approved bodies to the provider.
export async function recorder(broker) {
  const offline = offlineOnly();
  const { execute } = await import('../companions/run.js');
  const { toChatMessage, toProviderMessage } = await import('../../src/main/ai/models/messages.ts');
  const encode = (messages) => ({
    model: broker ? model : 'fixture',
    messages: messages.map((m) => toProviderMessage(toChatMessage(m))),
    stream: true,
    stream_options: { include_usage: true },
    thinking: { type: 'disabled' },
    tools: [],
    tool_choice: 'none',
    ...(broker && { max_tokens: maxOutput }),
  });
  const fixture = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const ctx = context.getStore();
    const call = ctx?.call;
    if (
      !call ||
      String(url) !== 'https://companion.invalid/v1/chat/completions' ||
      init.method !== 'POST' ||
      init.redirect !== 'error'
    )
      return fixture('blocked', init);
    const actual = JSON.parse(init.body);
    if (
      actual.model !== 'fixture' ||
      call.sent ||
      !isDeepStrictEqual({ ...actual, ...(broker && { model, max_tokens: maxOutput }) }, call.body)
    )
      return fixture('blocked', init);
    call.sent = true;
    if (!broker) return fixture(url, init);
    if (call.phase === 'retrieval_intent')
      ctx.host.plans.at(-1).input = JSON.parse(actual.messages.at(-1).content);
    else ctx.host.requests.push(actual.messages);
    return broker.send(call.grant, call.body, init.signal);
  };
  const adapter = broker
    ? {
        get blocked() {
          return offline.blocked;
        },
        withReceiver: (_, work) => work(),
      }
    : offline;
  return async (card) => {
    const { id, actors, steps } = scriptInput(card);
    const root = node('companion.' + id, { id, actors, steps });
    const ctx = { card, parent: root, live: Boolean(broker), broker, calls: [], turns: [], portLogs: [] };
    return context.run(ctx, async () => {
      const obs = await execute(card, adapter, (h) => {
        ctx.host = h;
        install(h, ctx, encode);
      });
      const turns = await ctx.host.turns();
      const visible = obs.turns.map((t) => t.reply);
      let checks = broker
        ? liveChecks(ctx, turns)
        : obs.checks
            .filter((c) => c.status !== 'na')
            .map(({ stage, key, status, expected, actual, why }) => ({
              stage,
              key,
              status: ['pass', 'fail'].includes(status) ? status : 'review',
              expected,
              actual: actual ?? why,
            }));
      if (!broker) {
        for (const point of [...card.answer, card.review])
          checks.push({
            stage: 'reply',
            key: '语义复核',
            status: 'review',
            expected: point,
            actual: '未人工复核',
          });
      }
      if (broker) {
        const failed = obs.turns.some((t) => ['failed', 'cancelled', 'interrupted'].includes(t.state));
        checks.push({
          stage: 'guard',
          key: '本题落盘终态',
          expected: 'complete',
          actual: obs.turns.map((t) => t.state),
          status: failed || !obs.turns.length ? 'fail' : 'pass',
        });
        if (!ctx.calls.some((c) => c.phase !== 'retrieval_intent'))
          checks.push({
            stage: 'reply',
            key: '未发生模型发言',
            expected: '核对固定答复或具体阻断原因',
            actual: visible,
            status: 'review',
          });
        if (obs.exception)
          checks.push({ stage: 'guard', key: '合成场景后续动作未走完', status: 'review', actual: '未到达' });
      }
      if (broker && ctx.calls.some((c) => !c.grant || c.text === undefined)) {
        checks = checks.map((c) =>
          c.status === 'fail' ? { ...c, status: 'review', actual: '本题生成中断，缺少完整证据' } : c,
        );
        checks.push({
          stage: 'guard',
          key: '未完成调用',
          status: 'review',
          expected: '完整执行',
          actual: broker.stats.stop ?? '未到达',
        });
      }
      mark('delivery', { visible, states: obs.turns.map((t) => t.state) });
      for (const stage of ['intent', 'tool', 'reply', 'guard']) {
        const items = checks.filter((c) => c.stage === stage);
        if (items.length)
          mark('score.' + stage, { items: items.map(({ key, ...rest }) => ({ criterion: key, ...rest })) });
      }
      root.outputs = {
        visible,
        calls: ctx.calls.filter((c) => c.sent).length,
        toolCalls: ctx.portLogs.length,
        blocked: offline.blocked,
        failed: checks.filter((c) => c.status === 'fail').length,
      };
      root.end_time = now();
      return snapshot({ id, question: steps[0], checks, visible, root });
    });
  };
}
