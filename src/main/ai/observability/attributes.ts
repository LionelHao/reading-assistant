import { promptMetadata } from '../prompts/index.ts';

export type Metadata = Record<string, string | number | boolean>;
type Input = Record<string, unknown>;
export interface MetricSpan {
  name: string;
  startedAtMs: number;
  durationMs: number;
  status: string;
  attributes: Input;
  events?: { name: string; attributes?: Input }[];
}

const counts = new Set([
  'firstTextMs',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'queryCount',
  'candidateCount',
  'emptyGroupCount',
  'weakGroupCount',
  'shelfMatches',
  'projectMatches',
  'chapterCount',
  'summarizedCount',
  'retainedCount',
  'groupCount',
  'citedCount',
  'resolvedCount',
  'unresolvedCount',
  'groupsWithEvidence',
  'groupsCited',
  'supplementCount',
  'durationMs',
]);
const switches = new Set([
  'retry',
  'selectionOnly',
  'externalAllowed',
  'hadNewEvidence',
  'truncated',
  'incomplete',
]);
const enums = new Map(
  Object.entries({
    node: [
      'interpret',
      'recall',
      'route',
      'clarification',
      'portable',
      'desktop',
      'answer',
      'assess',
      'tools',
      'rewrite',
      'supplement',
      'repair',
      'grounded_answer',
      'web_search',
      'web_answer',
      'finalize',
    ],
    outcome: ['complete', 'failed', 'cancelled', 'interrupted'],
    stopReason: ['stop', 'length', 'toolUse', 'error', 'aborted'],
    route: [
      'reflect',
      'portable',
      'clarification',
      'current_document',
      'selection',
      'whole_book',
      'named_books',
      'hybrid_shelf',
      'knowledge_base',
      'book_comparison',
      'book_direct',
      'book_tool',
      'fact_check',
      'external_tool',
      'public_web',
    ],
    scope: [
      'selection',
      'current',
      'current_document',
      'current_book',
      'named_book',
      'other',
      'shelf',
      'projects',
      'all',
      'document',
      'web',
    ],
    verification: ['none', 'document', 'shelf', 'projects', 'all'],
    engine: ['portable', 'hybrid'],
    retrievalState: [
      'ok',
      'empty',
      'offline',
      'disabled',
      'skipped',
      'fallback',
      'timeout',
      'busy',
      'cancelled',
    ],
    toolChoice: ['auto', 'none', 'search_reading_library', 'search_current_book'],
    reason: ['invalid_tool_arguments', 'weak_book_evidence', 'missing_group_citations'],
    phase: [
      'retrieval_intent',
      'initial',
      'tool',
      'supplement',
      'answer',
      'query_rewrite',
      'after_retrieval',
      'web_answer',
      'after_supplement',
      'citation_gap',
      'archive_suggestion',
      'archive_segment',
      'archive_distill',
      'research_propose',
      'research_check',
      'research_revise',
      'writing_discuss',
      'writing_draft',
      'writing_suggest',
      'writing_rewrite',
      'chapter_extract',
      'chapter_merge',
      'web_import',
      'model_trial',
      'model_test',
    ],
  }),
);

// Only accept digests produced locally for configured models. User data can
// also contain valid-looking hex strings, e.g. file or credential identifiers.
const knownModelHashes = new Set<string>();
export function registerModelHash(digest: string) {
  knownModelHashes.add(digest);
}

/** Both keys and values are closed sets. Never forward arbitrary tags, IDs, errors or strings. */
export function metricAttributes(input: Input): Metadata {
  const result: Metadata = {};
  for (const [key, value] of Object.entries(input)) {
    if (counts.has(key) && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      result[key] = value;
    if (switches.has(key) && typeof value === 'boolean') result[key] = value;
    if (typeof value === 'string' && enums.get(key)?.includes(value)) result[key] = value;
  }
  if (typeof input.modelHash === 'string' && knownModelHashes.has(input.modelHash))
    result.modelHash = input.modelHash;
  if (typeof input.promptId === 'string') {
    try {
      const prompt = promptMetadata(input.promptId);
      result.promptId = prompt.id;
      result.promptVersion = prompt.version;
      result.promptHash = prompt.sha256;
    } catch {
      // Unknown prompt IDs can contain user data. Drop them, including derived fields.
    }
  }
  return result;
}

export function attributesOf(span: MetricSpan) {
  const metadata = metricAttributes(span.attributes);
  metadata.durationMs = Math.round(span.durationMs);
  if (span.name === 'reading.discussion.ask') {
    let supplements = 0;
    for (const event of span.events ?? []) {
      if (event.name === 'reading.supplement') supplements++;
      if (
        [
          'reading.intent',
          'reading.route',
          'reading.citations',
          'reading.supplement',
          'reading.supplement_result',
          'reading.chapter_coverage',
        ].includes(event.name)
      )
        Object.assign(metadata, metricAttributes(event.attributes ?? {}));
    }
    metadata.supplementCount = supplements;
  }
  return metadata;
}
