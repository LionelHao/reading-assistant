import type {
  Companion,
  CompanionRequest,
  CompanionRun,
  CompanionSpeech,
  CompanionSuggestion,
} from './companions.ts';
import type { PastTurn } from './reading.ts';

export function publicQueryGuards(
  title: string,
  anchor: string,
  history: PastTurn[],
  turn?: PastTurn,
  companions?: Pick<CompanionRun, 'profiles' | 'roster'>,
) {
  const context = [title, anchor];
  // Profile text may inform a model request. Keep it inside the local leak check for public searches.
  for (const { name, description, soul } of companions?.profiles ?? []) {
    context.push(name, description);
    if (soul) context.push(soul);
  }
  for (const candidate of companions?.roster ?? []) {
    if (candidate.invite !== false) context.push(candidate.name, candidate.description);
  }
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
  retrySpeech?: string;
}

export function retryTarget(
  history: StoredTurn[],
  existing: StoredTurn,
  roster: readonly Companion[],
  requestedSpeechId?: string,
) {
  let root = existing;
  while (root.retryOf) {
    const original = history.slice(0, history.indexOf(root)).find((t) => t.id === root.retryOf);
    if (!original || original.question !== existing.question) throw new Error('无法核对原始讨论。');
    root = original;
  }
  if (root.action === 'web') throw new Error('联网许可已经用过，请重新明确发起联网请求。');
  if (root.action === 'recall') throw new Error('回看许可已经用过，请重新提问并确认。');
  // Bind to the original set even after one retry. A stale action must never
  // silently select a different speaker or a pending exchange slot.
  const targets =
    existing.speeches?.filter((s) => ['failed', 'cancelled', 'interrupted'].includes(s.state)) ?? [];
  if (targets.length > 1 && !requestedSpeechId) throw new Error('请指定要重试的发言。');
  const matches = targets.filter((s) => requestedSpeechId === undefined || s.id === requestedSpeechId);
  if (matches.length !== 1) throw new Error('找不到本次未完成的发言。');
  const [speech] = matches;
  if (
    history.some(
      (turn) => turn.retryOf === existing.id && (!turn.retrySpeech || turn.retrySpeech === speech.id),
    )
  )
    throw new Error('该发言已经重试过了。');
  const current = roster.find((p) => p.id === speech.partnerId);
  if (!current || current.version !== speech.version || current.name !== speech.name)
    throw new Error('这位伙伴的人格已更新，请重新提问。');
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
  targetVersion?: number;
  suggestion: CompanionSuggestion;
}

export function checkOffer(
  offer: Offer | undefined,
  history: StoredTurn[],
  action: Extract<CompanionRequest, { accept: string }>,
  roster: readonly Companion[],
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
  const speaker = roster.find((p) => p.id === offer.speaker);
  const proposal = offer.suggestion;
  const target = proposal.kind === 'invite' && roster.find((p) => p.id === proposal.partnerId);
  if (
    !speaker ||
    speaker.version !== last.speeches[0].version ||
    (proposal.kind === 'invite' &&
      (!target || target.invite === false || target.version !== offer.targetVersion))
  )
    throw new Error('伙伴已更新，这项建议已失效，请重新提问或点名。');
  return { last, suggestion: proposal, speaker: offer.speaker };
}

/** Scope the graph to its speakers and, when allowed, candidate metadata. Keep the snapshot reusable. */
export function rosterForTurn(roster: readonly Companion[], ids: string[], suggest: boolean): Companion[] {
  const selected = new Set(ids);
  return roster.flatMap((profile) => {
    if (selected.has(profile.id)) return [profile];
    if (!suggest || profile.invite === false) return [];
    const { id, name, description, version, promptId } = profile;
    return [{ id, name, description, version, promptId }];
  });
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
