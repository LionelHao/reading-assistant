export interface DiscussionRecord {
  id: string;
  kind: 'fact' | 'quote' | 'judgment' | 'hypothesis' | 'question' | 'gap';
  text: string;
  sources: string[];
  dependsOn: string[];
  aspect?: number;
  /** Source numbers inherited from accepted premises, excluding this record's own references. */
  basis: number[];
}

type ReadResult = { ok: true; record: DiscussionRecord } | { ok: false; reason: string };
const keys = new Set(['id', 'kind', 'text', 'sources', 'dependsOn', 'aspect']);
const idPattern = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/u;
const sourcePattern = /^\[本轮[1-9]\d{0,14}\]$/u;
const maxRecords = 64;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordKind(value: unknown): value is DiscussionRecord['kind'] {
  return (
    value === 'fact' ||
    value === 'quote' ||
    value === 'judgment' ||
    value === 'hypothesis' ||
    value === 'question' ||
    value === 'gap'
  );
}

function identifiers(value: unknown, pattern: RegExp): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxRecords &&
    value.every((id: unknown) => typeof id === 'string' && pattern.test(id)) &&
    new Set(value).size === value.length
  );
}

function invalidText(kind: DiscussionRecord['kind'], text: string) {
  const plain = text.normalize('NFKC');
  if (/https?:|www\.|(?:ftp|file|javascript|data|mailto|reader):|\]\s*[(:]|<[^>]+>/iu.test(plain))
    return 'link';
  // Only the host inserts cards. Never expose wire labels or a second embedded draft.
  if (/[\[【〔]\s*(?:\d|本轮|旧引)/u.test(plain)) return 'stale_citation';
  if (/[\p{Cc}\p{Zl}\p{Zp}{}【】〔〕]|\x60\x60\x60|^\s*\[/u.test(plain)) return 'invalid_record';
  if (kind !== 'gap' && !/[\p{L}\p{N}]/u.test(plain)) return 'invalid_record';
  if (/\?[\s*_"'”」』)》.!。]*$/u.test(plain)) {
    if (kind === 'fact') return 'not_verification';
    if (kind === 'judgment' || kind === 'hypothesis') return 'not_judgment';
  }
}

/** One ledger per speaker. The host must verify evidence, scope and attribution
 * before settling a row. A rejected id cannot be reused to repair a dependency. */
export function discussionRecords() {
  const ledger = new Map<string, number[] | null>();
  const pending = new Map<string, { record: DiscussionRecord; support: number[] }>();
  let count = 0;
  function read(line: string): ReadResult {
    if (++count > maxRecords) return { ok: false, reason: 'record_limit' };
    if (typeof line !== 'string' || line.length > 12288 || /[\r\n]/u.test(line))
      return { ok: false, reason: 'invalid_record' };
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      // Parser diagnostics can contain raw model output.
      return { ok: false, reason: 'invalid_record' };
    }
    if (!object(row) || typeof row.id !== 'string' || !idPattern.test(row.id))
      return { ok: false, reason: 'invalid_record' };
    const { id, kind, aspect, sources = [], dependsOn = [] } = row;
    if (ledger.has(id)) {
      // Content already shown remains visible, but the id is now ambiguous.
      ledger.set(id, null);
      pending.delete(id);
      return { ok: false, reason: 'duplicate_id' };
    }
    ledger.set(id, null);
    // The wire schema is flat. More property separators than own properties
    // means JSON.parse discarded a repeated field or a nested object is present.
    const fields = Object.keys(row);
    const separators = line.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length - 1;
    if (separators !== fields.length || fields.some((key) => !keys.has(key)) || !recordKind(kind))
      return { ok: false, reason: 'invalid_record' };
    if (
      aspect !== undefined &&
      (typeof aspect !== 'number' || !Number.isInteger(aspect) || aspect < 1 || aspect > 3)
    )
      return { ok: false, reason: 'invalid_record' };
    const content = kind === 'gap' && row.text === undefined ? '' : row.text;
    if (typeof content !== 'string' || content.length > 4096) return { ok: false, reason: 'invalid_record' };
    const issue = invalidText(kind, content);
    if (issue) return { ok: false, reason: issue };
    if (!identifiers(sources, sourcePattern)) return { ok: false, reason: 'stale_citation' };
    const factual = kind === 'fact' || kind === 'quote';
    if (factual && !sources.length) return { ok: false, reason: 'missing_citation' };
    if (!factual && sources.length) return { ok: false, reason: 'invalid_record' };
    if (!identifiers(dependsOn, idPattern)) return { ok: false, reason: 'dependent_claim' };
    const support = new Set<number>();
    for (const parent of dependsOn) {
      const inherited = ledger.get(parent);
      if (!inherited) return { ok: false, reason: 'dependent_claim' };
      for (const number of inherited) support.add(number);
    }
    const record: DiscussionRecord = {
      id,
      kind,
      text: content.trim(),
      sources,
      dependsOn,
      ...(aspect !== undefined && { aspect }),
      basis: [...support],
    };
    if (kind !== 'gap' && kind !== 'question') {
      for (const marker of sources) support.add(Number(marker.slice(3, -1)));
      pending.set(id, { record, support: [...support] });
    }
    return { ok: true, record };
  }
  function settle(record: DiscussionRecord, accepted: boolean) {
    const entry = pending.get(record.id);
    if (entry?.record !== record) return;
    pending.delete(record.id);
    if (accepted) ledger.set(record.id, entry.support);
  }
  return { read, settle };
}
