import type { SpeechOutcome } from '../../domain/answer-units.ts';
import type { BrowseNotes } from '../../application/note-browser.ts';
import type {
  Anchor,
  Body,
  Book,
  Chapter,
  Evidence,
  PastTurn,
  RetrievalBounds,
  RetrievalPlan,
  Shelf,
  Source,
  Turn,
} from '../../domain/reading.ts';
import type { Message } from '../../types.ts';
import type { RecallMaterial } from '../../domain/discussion-recall.ts';
import type { webSearchIntent } from '../../domain/web-intent.ts';
import type { noDiscussionTrace } from '../../discussion-telemetry.ts';
import type { CompanionRun, CompanionSources } from '../../domain/companions.ts';

export type PortableRequest = {
  question: string;
  document: string;
  title: string;
  anchor: Anchor;
  history: PastTurn[];
  retrieval?: Pick<RetrievalPlan, 'scope' | 'queries'>;
};
export interface PortableContext {
  aspectEvidence?: { aspect: string; sources: number[] }[];
  messages: { role: 'assistant' | 'system' | 'user'; content: string }[];
  sources: Evidence[];
}
export interface PublicWebPort {
  enabled(): Promise<boolean>;
  search(query: string, signal: AbortSignal): Promise<{ sources: Source[]; note?: string }>;
}
export interface DiscussionRun {
  /** Per invocation only. These counters are neither persisted in the turn nor sent to models. */
  delivery?: SpeechOutcome[];
  observeParagraph?(event: { index: number; reason: string; numbers: number[] }): void;
  authorizeModelInput?(phase: string, messages: readonly Message[]): Promise<void>;
  companions?: CompanionRun;
  recall?: { explicit: boolean; material: RecallMaterial[]; validate(): Promise<void> };
  pastDiscussions?(query: string, sources: CompanionSources): Promise<Source[]>;
  validMemory?(source: Source): boolean;
  validDependency?(key: string): boolean;
  planIntent?(run: DiscussionRun, bounds: RetrievalBounds, localQuestion?: string): Promise<RetrievalPlan>;
  retrievalPlan?: RetrievalPlan;
  loadBody?(): Promise<Body>;
  publicWeb?: PublicWebPort;
  webIntent?: ReturnType<typeof webSearchIntent>;
  item: Book;
  body: Body;
  anchor: Anchor;
  history: PastTurn[];
  selectionOnlyDocument?: string;
  personalSelection?: string[];
  noCurrentDocument?: boolean;
  useChapterNotes: boolean;
  turn: Turn;
  signal: AbortSignal;
  tracing: typeof noDiscussionTrace;
  publish(): Promise<unknown>;
  progress(message: string): void;
  library: { list?(): Promise<{ items: Book[] }> };
  shelf: Shelf;
  projects: {
    browseNotes?: BrowseNotes;
    search(
      query: string,
      project: string | undefined,
      overview: boolean | undefined,
      signal: AbortSignal,
      hint: string,
      sources?: CompanionSources,
      inventory?: boolean,
      options?: { allowStale: boolean },
    ): Promise<{ hits: Source[]; note?: string; projectCount?: number; projectIds?: string[] }>;
  };
  chapterStudy?: {
    ready(id: string): unknown[];
    overview(id: string, pages: string[], enabled: boolean): Chapter[];
  };
  portable?: {
    prepare(input: PortableRequest, signal: AbortSignal): Promise<PortableContext>;
    allowsDocument?(origin: string, document: string): boolean;
  };
}
