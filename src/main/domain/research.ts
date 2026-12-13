/** Private, reader-owned history. Sources are numbered by the approved review. */
export type ResearchStatus = 'waiting' | 'settled' | 'paused' | 'archived';
export type ResearchFinding = {
  hypothesis: string;
  alternative: string;
  challenge: string;
  gap: string;
  progress: string;
  followUp: string;
  citations: number[];
};
export type ResearchEdition = ResearchFinding & {
  responses?: { text: string; createdAt: string }[];
  reviewId: string;
  createdAt: string;
  questionVersion: number;
  author: 'discovery';
};
export type ResearchDecision = {
  reviewId: string;
  choice: 'accept' | 'reject' | 'close';
  reason: string;
  createdAt: string;
};
export type ResearchProject = {
  questionId: string;
  revision: number;
  status: ResearchStatus;
  createdAt: string;
  editions: ResearchEdition[];
  decisions: ResearchDecision[];
};
export type ResearchCommand =
  | { type: 'begin'; questionId: string }
  | { type: 'answer'; questionId: string; revision: number; reviewId: string; text: string }
  | { type: 'status'; questionId: string; revision: number; status: ResearchStatus }
  | {
      type: 'decide';
      questionId: string;
      revision: number;
      reviewId: string;
      choice: ResearchDecision['choice'];
      reason: string;
    };
export type ResearchAppend = {
  questionId: string;
  revision: number;
  questionVersion: number;
  finding: ResearchFinding;
};
export type ResearchCandidate = {
  round?: number;
  questionId: string;
  session: string;
  date: string;
  kind: 'support' | 'challenge' | 'gap' | 'distinguish' | 'boundary' | 'inspire' | 'correction';
  revisit?: string;
};
export type ResearchMemory = {
  round?: number;
  session: string;
  date: string;
  text: string;
};
