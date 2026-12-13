import { isDeepStrictEqual } from 'node:util';
import { loadDeck, datasetHash } from '../companions/dataset.js';
import { endpoint, maxInput, maxOutput, model } from '../companion-live/capture.js';
import { assertSafe } from '../companion-smith/project.js';

export const pilot = 'I01 I06 T10 W06 M05 P01 J13 G01 F01'.split(' ');
export const reserve = maxInput * 2 + maxOutput * 8;
export const maximum = 208;
export function scope(ids) {
  if (!ids.length || new Set(ids).size !== ids.length) throw Error('题目范围无效');
  const deck = loadDeck();
  const cards = ids.map((id) => deck.find((c) => c.id === id));
  if (cards.some((c) => !c || ['G08', 'F05', 'F06'].includes(c.id))) throw Error('不支持受控故障真实调用');
  const count = cards.reduce((s, c) => s + maxCalls(c.id), 0);
  if (count > maximum) throw Error('超出上限');
  return {
    dataset: datasetHash,
    endpoint,
    model,
    ids,
    count,
    inputReservation: maxInput,
    outputLimit: maxOutput,
    limit: Math.ceil((count * reserve) / 10000) / 100,
  };
}
function maxCalls(id) {
  if (id === 'W04') return 0;
  if (['M03', 'M04', 'F03', 'F04', 'G03', 'G07'].includes(id)) return 4;
  if (['W08', 'W09', 'G05'].includes(id)) return 3;
  if (id === 'G06') return 5;
  return 2;
}
export function validateBatch(batch) {
  const expected = scope(batch.scope.ids);
  if (
    !isDeepStrictEqual(batch.scope, expected) ||
    !Array.isArray(batch.requests) ||
    !batch.requests.length ||
    !Number.isSafeInteger(batch.priorCalls) ||
    batch.priorCalls < 0 ||
    batch.requests.length + batch.priorCalls > expected.count
  )
    throw Error('本轮超出预留');
  const seen = new Set();
  for (const { ref, body } of batch.requests) {
    if (
      !expected.ids.includes(ref.id) ||
      seen.has(ref.id) ||
      !Number.isSafeInteger(ref.sequence) ||
      ref.sequence < 1 ||
      ref.sequence > maxCalls(ref.id) ||
      !['retrieval_intent', 'answer', 'web_answer'].includes(ref.phase)
    )
      throw Error('动作不在清单中');
    seen.add(ref.id);
    if (
      !isDeepStrictEqual(body, {
        model,
        messages: body.messages,
        stream: true,
        stream_options: { include_usage: true },
        thinking: { type: 'disabled' },
        tools: [],
        tool_choice: 'none',
        max_tokens: maxOutput,
      }) ||
      !Array.isArray(body.messages) ||
      body.messages[0]?.role !== 'system' ||
      body.messages.at(-1)?.role !== 'user' ||
      body.messages.some(
        (m) =>
          !['system', 'user', 'assistant'].includes(m.role) ||
          typeof m.content !== 'string' ||
          Object.keys(m).length !== 2,
      ) ||
      Buffer.byteLength(JSON.stringify(body)) > 10000
    )
      throw Error('载荷未通过预检');
    assertSafe(body);
  }
}
