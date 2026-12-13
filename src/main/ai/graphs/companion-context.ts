import { canReadTurn, discussionWindow } from '../../domain/companion-context.ts';
import type { PastTurn } from '../../domain/reading.ts';
import type { Message } from '../../types.ts';
import type { DiscussionRun } from './ports.ts';

export function visibleTurn(run: DiscussionRun, turn: PastTurn) {
  if (!run.companions) return true;
  const { item, anchor, portable } = run;
  return canReadTurn(
    turn,
    run.companions.preferences.sources,
    item.id,
    anchor,
    (id) => portable?.allowsDocument?.(item.id, id) ?? true,
  );
}

export function companionWindow(run: DiscussionRun, fixedInput: unknown) {
  return discussionWindow(run.history, run.turn.question, (turn) => visibleTurn(run, turn), fixedInput);
}

export function companionMessages(run: DiscussionRun, fixedInput: unknown): Message[] {
  const { history, historyCoverage } = companionWindow(run, fixedInput);
  if (historyCoverage) {
    run.turn.searchNote = [run.turn.searchNote, historyCoverage].filter(Boolean).join(' ');
  }
  return history.flatMap<Message>(({ reply, ...reader }) => [
    { role: 'user', content: JSON.stringify(reader) },
    { role: 'assistant', content: [{ type: 'text', text: reply }], stopReason: 'stop' },
  ]);
}
