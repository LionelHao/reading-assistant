import type { Reference } from './highlight-input.ts';
import type { WritingRun, WritingSource } from '../domain/writing.ts';
import type { Work, Revision, Turn, Excerpt } from './writing-input.ts';

export interface WritingStore {
  list(): {
    works: (Omit<Revision, 'body' | 'createdAt'> & {
      id: string;
      projectId: string | null;
      excerpt: string;
      updatedAt: string;
    })[];
    projects: { id: string; name: string }[];
    ideas: { id: string; text: string }[];
    sources: WritingSource[];
  };
  read(id: string): Work;
  readTurns(id: string): Turn[];
  save(work: Work, expected: number | null): void;
  progress(id: string, turn: Turn): void;
  add(kind: 'project' | 'idea', value: string): void;
  setSources(sources: WritingSource[]): void;
  load(id: string): unknown;
  persist(id: string, value: unknown): void;
  published(id: string, version: number): void;
  publishedWorks(): { id: string; version: number; title: string; body: string }[];
  close(): void;
}

export interface WritingPorts {
  highlightAccess?: {
    verify(refs: Reference[]): Promise<void>;
    allowedHistory(turns: Turn[]): Promise<Turn[]>;
  };
  store: WritingStore;
  generate(input: WritingRun): Promise<{ text: string; truncated: boolean }>;
  partner(id: string): { name: string; version: number; soul: string } | undefined;
  retrieve(source: WritingSource, query: string, signal: AbortSignal): Promise<Excerpt[]>;
  current(items: Excerpt[]): Promise<boolean[]>;
  viewpoint(id: string): { title: string; text: string } | undefined;
  publication: {
    preview(
      id: string,
      version: number,
    ): { token: string; path: string; historyPath: string; content: string; edition: number };
    cancel(token: string): void;
    publish(token: string): Promise<void>;
    close(): void;
  };
}
