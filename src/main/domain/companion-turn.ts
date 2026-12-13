import type {
  Companion,
  CompanionRequest,
  CompanionRun,
  CompanionSpeech,
  CompanionSuggestion,
} from './companions.ts';
import type { PastTurn } from './reading.ts';

export function publicQueryGuards(title: string, anchor: string, history: PastTurn[], turn?: PastTurn) {
  const context = [title, anchor];
  for (const entry of history) {
    context.push(entry.question, entry.reply);
    for (const source of entry.sources ?? []) context.push(source.title, source.text);
  }
  for (const source of turn?.sources ?? []) context.push(source.title, source.text);
  return context;
}

export function stopSpeech(turn: PastTurn, state: 'failed' | 'interrupted' | 'cancelled') {
  const speeches = turn.speeches;
  const current =
    speeches?.find((s) => s.state === 'streaming') ?? speeches?.find((s) => s.state === 'pending');
  if (current) current.state = state;
  turn.state = state;
}

interface StoredTurn extends PastTurn {
  id: string;
  retryOf?: string;
}

export function retryTarget(history: StoredTurn[], existing: StoredTurn) {
  if (history.some((turn) => turn.retryOf === existing.id)) throw new Error('该发言已经重试过了。');
  let root = existing;
  while (root.retryOf) {
    const original = history.slice(0, history.indexOf(root)).find((t) => t.id === root.retryOf);
    if (!original || original.question !== existing.question) throw new Error('无法核对原始讨论。');
    root = original;
  }
  if (root.action === 'web') throw new Error('联网许可已经用过，请重新明确发起联网请求。');
  if (root.action === 'recall') throw new Error('回看许可已经用过，请重新提问并确认。');
  const speech = existing.speeches?.find((s) => s.state === existing.state);
  if (!speech) throw new Error('找不到本次未完成的发言。');
  const firstRound =
    speech.phase === 'response' ? root.speeches?.filter((s) => s.phase === 'first') : undefined;
  if (
    speech.phase === 'response' &&
    (firstRound?.length !== 2 || firstRound.some((s) => s.state !== 'complete'))
  )
    throw new Error('缺少双方的完整首答。');
  return { root, speech, firstRound };
}

/** A displayed offer references one user-visible turn. It exists only in this process. */
export interface Offer {
  turnId: string;
  count: number;
  speaker: string;
  suggestion: CompanionSuggestion;
}

export function checkOffer(
  offer: Offer | undefined,
  history: StoredTurn[],
  action: Extract<CompanionRequest, { accept: string }>,
) {
  const last = history.at(-1);
  if (
    !offer ||
    offer.turnId !== action.accept ||
    last?.id !== action.accept ||
    last.state !== 'complete' ||
    offer.count !== history.length ||
    last.speeches?.length !== 1 ||
    last.speeches[0].partnerId !== offer.speaker ||
    (offer.suggestion.kind === 'web') !== Boolean(action.query)
  )
    throw new Error('这项建议已失效，请重新提问或点名。');
  return { last, suggestion: offer.suggestion, speaker: offer.speaker };
}

export function allocateSpeeches(run: CompanionRun, ids: string[], nextId: () => string): CompanionSpeech[] {
  run.profiles = ids.map((id) => {
    const profile = run.roster.find((p) => p.id === id);
    if (!profile) throw new Error('该阅读伙伴不可用，请重新选择。');
    return profile;
  });
  const slot = (p: Companion, phase: CompanionSpeech['phase']): CompanionSpeech => ({
    id: nextId(),
    name: p.name,
    partnerId: p.id,
    version: p.version,
    phase,
    state: 'pending',
    text: '',
  });
  if (run.firstRound) return run.profiles.map((p) => slot(p, 'response'));
  const first = run.profiles.map((p) => slot(p, 'first'));
  return run.mode === 'exchange' ? [...first, ...run.profiles.map((p) => slot(p, 'response'))] : first;
}
