import type {
  Anchor,
  Body,
  Book,
  Chapter,
  Evidence,
  PastTurn,
  Shelf,
  Source,
  Turn,
} from '../../domain/reading.ts';
import type { noDiscussionTrace } from '../../discussion-telemetry.ts';

export type PortableRequest = {
  question: string;
  document: string;
  title: string;
  anchor: Anchor;
  history: PastTurn[];
};
export interface PortableContext {
  messages: { role: 'assistant' | 'system' | 'user'; content: string }[];
  sources: Evidence[];
}
export interface DiscussionRun {
  item: Book;
  body: Body;
  anchor: Anchor;
  history: PastTurn[];
  selectionOnlyDocument?: string;
  useChapterNotes: boolean;
  turn: Turn;
  signal: AbortSignal;
  tracing: typeof noDiscussionTrace;
  publish(): Promise<unknown>;
  progress(message: string): void;
  library: { list?(): Promise<{ items: Book[] }> };
  shelf: Shelf;
  projects: {
    search(
      query: string,
      project: string | undefined,
      overview: boolean | undefined,
      signal: AbortSignal,
      hint: string,
    ): Promise<{ hits: Source[]; note?: string }>;
  };
  chapterStudy?: {
    ready(id: string): unknown[];
    overview(id: string, pages: string[], enabled: boolean): Chapter[];
  };
  portable?: { prepare(input: PortableRequest, signal: AbortSignal): Promise<PortableContext> };
}
