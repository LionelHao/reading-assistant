import type { CompanionSpeech, CompanionSuggestion } from './companions.ts';

/** Stable, serializable reading data. Neither provider messages nor native handles belong here. */
export type Scope = 'selection' | 'current' | 'other' | 'shelf' | 'projects' | 'all';
export type Limit = Exclude<Scope, 'other' | 'all'> | null;
export type Verification = 'document' | 'shelf' | 'projects' | 'all' | null;
export interface RetrievalPlan {
  discussion?: 'reflect' | 'explore';
  /** Host-derived local instruction. The persisted turn keeps the original question. */
  localQuestion?: string;
  scope: Scope;
  queries: { aspect: string; localQuery: string; webQuery?: string }[];
  clarification?: string;
}
export interface RetrievalBounds {
  scope: Scope;
  locked: boolean;
  allowWeb: boolean;
  onlyWeb: boolean;
  omitHistory: boolean;
}
export interface Book {
  id: string;
  title: string;
  kind: string;
}
export interface Body {
  pages?: string[];
  text?: string;
}
export interface Anchor {
  scope?: 'selection' | 'document';
  text: string;
  page: number | null;
  start?: number;
  end?: number;
  sourceStart?: number;
  pilotCitation?: boolean;
}
export interface Source {
  kind: 'library' | 'project' | 'web';
  document?: string;
  title: string;
  text: string;
  page?: number | null;
  start?: number;
  end?: number;
  sourceStart?: number;
  sourceEnd?: number;
  path?: string;
  url?: string;
  retrievedAt?: string;
  publishedAt?: string;
  contentHash?: string;
  locator?: string;
  sectionPath?: string;
  pilotCitation?: boolean;
  sourcePrefix?: string;
  sourceSuffix?: string;
  interviewQuestion?: boolean;
}
export type Evidence = Source & { number: number };
export interface Query {
  query: string;
  sectionHint?: string;
}
export interface Group {
  query: string;
  sources: Source[];
  confident?: boolean;
  suggestedChapter?: number;
}
export interface Lookup extends Query {
  sources: number[];
  suggestedChapter?: number;
  note?: string;
}
export interface Chapter {
  title: string;
  page: number;
  ready: boolean;
  summary: string[];
  sources: Source[];
}
export interface PastTurn {
  speeches?: CompanionSpeech[];
  action?: 'invite' | 'web' | 'recall';
  state: string;
  question: string;
  reply: string;
  sources: Evidence[];
  focusDocuments?: string[];
}
export interface Turn extends PastTurn {
  suggestion?: CompanionSuggestion;
  bookLookups?: Lookup[];
  lookupVersion?: 2;
  lookups?: {
    query: string;
    shelfMatches: number | null;
    projectMatches: number | null;
    projectUnavailable?: boolean;
    shelfScope?: 'current';
    subjectMatches?: number;
  }[];
  searchNote?: string;
  chapterCoverage?: { total: number; summarized: string[]; missing: string[] };
  modelRuns?: {
    elapsedMs: number;
    stop: string;
    usage?: { input: number; output: number; cacheRead?: number };
  }[];
}
export interface Shelf {
  search(
    query: string,
    options: {
      only?: string;
      exclude?: string;
      allowedDocuments?: string[];
      perDocumentLimit?: number;
      distinctPages?: boolean;
      limit: number;
      signal: AbortSignal;
      semantic?: boolean;
    },
  ): Promise<Source[]>;
  searchBook(
    document: string,
    queries: Query[],
    signal: AbortSignal,
    options?: { notes: unknown[] | (() => unknown[]) },
  ): Promise<Group[]>;
  bookHeadings(document: string, query: string): unknown;
}
export interface Target {
  books: Book[];
  previousQuestion?: string;
  clarification?: string;
}
