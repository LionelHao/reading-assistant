import { createHash } from 'node:crypto';
import { noteScope } from '../../src/main/domain/companion-context.ts';
import { verifySnapshot } from './reading-snapshot.js';

export const emptyEvidence = () => ({
  requests: [],
  entries: [],
  delivered: [],
  inputs: [],
  speeches: [],
  effects: [],
  profileFrozen: true,
  overLimit: false,
  compressions: 0,
  retrieval: 'frozen-keyword',
});

function material(source, manifest, origin) {
  const { document, path, title, text, page, start, end, memory, number } = source;
  const book = manifest.books.find((b) => b.id === document);
  const range = source.locator?.match(/^L(\d+)-L(\d+)$/u);
  const scope = memory
    ? 'discussions'
    : source.kind === 'web'
      ? 'web'
      : path
        ? noteScope(path)
        : origin === document
          ? 'current'
          : 'shelf';
  const version = memory
    ? source.contentHash
    : path
      ? manifest.notes[path]
      : (book?.textSnapshot ?? document);
  return {
    scope,
    doc: path ?? document ?? source.url,
    title: book?.label ?? title,
    path,
    text,
    version,
    citation: number,
    line: range ? Number(range[1]) : undefined,
    endLine: range ? Number(range[2]) : undefined,
    page: page ?? undefined,
    start: start == null ? undefined : start + 1,
    end: end ?? undefined,
    ...memory,
  };
}

function argumentsOf(call) {
  try {
    return JSON.parse(call.argumentsJson) ?? {};
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

// Observations in the model messages are cumulative. Count each batch once,
// including rejected calls, and distinguish selected evidence from candidates.
export function observeTurn(turn, manifest, origin, evidence, snapshot) {
  let batches = 0;
  const refs = new Map(),
    seen = new Set();
  const seq = () => evidence.requests.length + evidence.inputs.length + evidence.speeches.length + 1;
  function collect(call, reply, batch) {
    const result = JSON.parse(reply.content);
    const { source, query, ref } = argumentsOf(call);
    const op = call.name;
    const parent = refs.get(ref);
    const match = source ?? parent?.scope ?? { recall: 'history', webSearch: 'web' }[op] ?? 'unknown';
    const event = {
      turn,
      op,
      scope: match,
      seq: seq(),
      batch,
      status: result.status ?? 'ok',
      blocked: ['denied', 'invalid'].includes(result.status),
    };
    if (typeof ref === 'string') event.ref = ref;
    if (typeof query === 'string') event.query = query;
    if (op === 'webSearch') event.pages = result.evidence?.length ?? 0;
    evidence.requests.push(event);
    const point = { turn, batch, seq: event.seq };
    for (const [key, kind] of [
      ['folders', 'folder'],
      ['documents', 'document'],
      ['books', 'book'],
      ['projects', 'project'],
    ]) {
      for (const row of result[key] ?? []) {
        const entry = {
          ...point,
          kind,
          scope: row.source ?? parent?.scope ?? match,
          title: row.name ?? row.title ?? row.project,
          count: row.count,
          summary: row.summary,
          parent: parent?.title,
          ref: row.ref,
        };
        if (row.ref) refs.set(row.ref, entry);
        evidence.entries.push(entry);
      }
    }
    const items = [];
    for (const item of result.evidence ?? []) {
      const raw = snapshot().find((s) => s.number === item.number);
      verifySnapshot(raw && raw.text === item.text, '工具交付内容与当轮存档不符。');
      const fragment = material(raw, manifest, origin);
      if (op === 'recall') {
        fragment.scope = 'history';
        fragment.round = result.round;
      }
      if (item.ref) refs.set(item.ref, fragment);
      items.push({ ...fragment, ...point, ref: item.ref });
    }
    if (op === 'recall' && result.round)
      items.push({
        ...point,
        scope: 'history',
        round: result.round,
        question: result.question,
        reply: result.reply,
      });
    if (items.length) {
      if (op === 'read') event.scope = items[0].scope;
      if (items.every((item) => item.doc === items[0].doc)) {
        const { doc, title, path } = items[0];
        Object.assign(event, { doc, title, path });
      }
      evidence.delivered.push(...items);
    } else if (op === 'read' && parent) event.title = parent.title;
    if (!['list', 'search', 'read', 'recall', 'webSearch'].includes(op))
      evidence.effects.push({ op, applied: false });
  }
  return {
    async authorizeModelInput(phase, messages) {
      const user = messages.find((m) => m.role === 'user');
      if (phase === 'history') {
        evidence.overLimit = true;
        evidence.compressions++;
        evidence.inputs.push({
          turn,
          phase,
          seq: seq(),
          actor: '',
          batch: 0,
          question: '',
          history: JSON.parse(user.content),
        });
        return;
      }
      const {
        speaker,
        selection,
        question,
        firstRound,
        history,
        evidence: initial,
      } = JSON.parse(user.content);
      let batch = 0;
      const results = messages.filter((m) => m.role === 'toolResult');
      let index = 0;
      for (const msg of messages) {
        if (msg.role !== 'assistant') continue;
        batch++;
        for (const call of msg.content.filter((block) => block.type === 'toolCall')) {
          const result = results[index++];
          verifySnapshot(result?.toolCallId === call.id);
          if (batch > batches) collect(call, result, batch);
        }
      }
      batches = batch;
      const evidenceHash = createHash('sha256')
        .update(JSON.stringify([selection, history, initial, results.map((r) => r.content)]))
        .digest('hex');
      const input = {
        turn,
        seq: seq(),
        phase: phase === 'shared' ? 'shared' : firstRound ? 'response' : 'first',
        actor: speaker?.name ?? '',
        question,
        firstRound,
        selection,
        history,
        evidenceHash,
        batch,
      };
      evidence.inputs.push(input);
      if (!batch && !seen.has('initial')) {
        seen.add('initial');
        for (const item of initial) {
          const raw = snapshot().find((s) => s.number === item.number);
          verifySnapshot(raw?.text === item.text, '划线或给定原文未送达。');
          const row = material(raw, manifest, origin);
          if (raw.document === origin && raw.text === selection) row.scope = 'selection';
          if (raw.fromHistory) row.scope = 'history';
          evidence.delivered.push({ ...row, turn, seq: input.seq, batch });
        }
      }
    },
    notify(update) {
      if (update.type !== 'turn') return;
      for (const speech of update.turn.speeches ?? []) {
        if (speech.state !== 'complete' || seen.has(speech.id)) continue;
        seen.add(speech.id);
        evidence.speeches.push({
          turn,
          actor: speech.name,
          phase: speech.phase,
          text: speech.text,
          citations: speech.sourceNumbers ?? [],
          seq: seq(),
        });
      }
    },
  };
}
