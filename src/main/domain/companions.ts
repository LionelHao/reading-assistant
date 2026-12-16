export interface CompanionSources {
  current: boolean;
  shelf: boolean;
  work: boolean;
  viewpoints: boolean;
  daily: boolean;
  inbox: boolean;
}
export interface CompanionPreferences {
  defaultId: string;
  sources: CompanionSources;
}
export interface Companion {
  id: string;
  name: string;
  description: string;
  promptId: string;
  version: number;
  /** Only local edits carry text. Never copy it to a speech, history, trace tags or a candidate. */
  soul?: string;
  invite?: boolean;
}
export type CompanionRequest =
  | {
      ids: string[];
      mode: 'independent' | 'exchange';
      recall?: { token: string; approved: boolean; selected?: string[] };
    }
  | { accept: string; query?: string };
export interface RecalledRound {
  number: number;
  title: string;
  date: string;
  round: number;
  question: string;
  replies: { partnerId?: string; name: string; text: string }[];
}
export interface CompanionSpeech {
  id: string;
  partnerId: string;
  name: string;
  version: number;
  phase: 'first' | 'response';
  text: string;
  state: 'pending' | 'streaming' | 'complete' | 'cancelled' | 'failed' | 'interrupted';
  replyTo?: string;
  sourceNumbers?: number[];
}
export type CompanionSuggestion =
  { kind: 'invite'; partnerId: string; reason: string } | { kind: 'web'; query: string; reason: string };
export interface CompanionRun {
  recall?: RecalledRound[];
  reflection?: boolean;
  profiles: Companion[];
  roster: Companion[];
  preferences: CompanionPreferences;
  mode: 'independent' | 'exchange';
  suggest: boolean;
  firstRound?: CompanionSpeech[];
  approvedQuery?: string;
  originalQuestion?: string;
  invitationReason?: string;
  previousAnswer?: string;
}

/** Old clients and archives retain the author and the same citation numbers. */
export function speechTranscript(speeches: readonly CompanionSpeech[]) {
  return speeches
    .filter((speech) => speech.text.trim())
    .map((speech) => `**${speech.name}${speech.phase === 'response' ? ' · 回应' : ''}**\n\n${speech.text}`)
    .join('\n\n');
}
