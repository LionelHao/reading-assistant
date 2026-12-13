import { offlineOnly, stream } from '../companions/offline.js';
import { datasetHash, fingerprint, loadDeck } from '../companions/dataset.js';
import { isDeepStrictEqual } from 'node:util';

export const model = 'deepseek-flash';
export const endpoint = 'https://api.deepseek.com/chat/completions';
export const maxOutput = 1024;
export const maxInput = 12000;

// Run in a dedicated offline process. Each substitution targets one request. In
// particular we never use one candidate's output to prepare another model call.
export async function isolatedHost() {
  const offline = offlineOnly();
  const { execute } = await import('../companions/run.js');
  const fixture = globalThis.fetch;
  return async (card, replace, collect = false) => {
    let host;
    const trace = [];
    globalThis.fetch = async (url, init) => {
      const body = { ...JSON.parse(init.body), model, max_tokens: maxOutput };
      // The simulated web transport stamps the local clock. Freeze just that field.
      const message = body.messages.at(-1);
      const data = JSON.parse(message.content);
      for (const source of data.evidence ?? []) {
        if (source.kind === 'web' && source.retrievedAt) {
          source.retrievedAt = '2026-12-12T00:00:00.000Z';
          message.content = JSON.stringify(data);
        }
      }
      const answer = await fixture(url, init);
      const event = host.events.findLast((e) => ['planner', 'speaker'].includes(e.kind));
      const phase = event.kind === 'planner' ? 'intent' : 'reply';
      const index = phase === 'intent' ? host.plans.length - 1 : host.requests.length - 1;
      const ref = { id: card.id, phase, index };
      const turn = host.sent.at(-1);
      const entry = { ref, body, event, turn: turn?.id, actor: event.detail.actor };
      trace.push(entry);
      if (collect && included(ref)) {
        const chunk = (await answer.clone().text()).split('\n')[0];
        entry.sample = JSON.parse(chunk.slice(6)).choices[0].delta.content;
      }
      if (replace && isDeepStrictEqual(replace.ref, ref)) return stream(replace.text);
      return answer;
    };
    try {
      const row = await execute(card, offline, (h) => {
        host = h;
      });
      return { host, row, trace };
    } finally {
      globalThis.fetch = fixture;
    }
  };
}

function included(ref) {
  return ref.phase === 'intent' || !['F05', 'F06', 'G08'].includes(ref.id);
}

export async function capture(existing, observe) {
  const run = existing ?? (await isolatedHost());
  const unique = new Map(),
    excluded = [];
  for (const card of loadDeck()) {
    const { trace, row, host } = await run(card, undefined, Boolean(observe));
    if (row.exception || row.checks.some((c) => ['fail', 'missing', 'unreached'].includes(c.status)))
      throw Error('离线前置校验未通过 ' + card.id);
    if (!trace.length) excluded.push({ id: card.id, reason: '设备关闭，未进生成' });
    for (const { ref, body, sample, actor } of trace) {
      if (!included(ref)) {
        excluded.push({ ...ref, reason: '受控故障、取消或重试' });
        continue;
      }
      const sha = fingerprint(body);
      observe?.({
        ref,
        sha,
        actor,
        sample,
        expected: ref.phase === 'intent' ? host.plans[ref.index].parsed : undefined,
      });
      if (!unique.has(sha)) unique.set(sha, { sha, refs: [], body });
      unique.get(sha).refs.push(ref);
    }
  }
  return { datasetHash, endpoint, maxInput, maxOutput, excluded, requests: [...unique.values()] };
}
