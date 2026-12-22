import { z } from 'zod';
import { canReadWithMemory, type HistoryMemory } from '../domain/agent-history.ts';
import { speechTranscript, type CompanionSources } from '../domain/companions.ts';
import { recallSource, standaloneWords } from '../domain/discussion-recall.ts';
import type { Anchor, PastTurn, Source } from '../domain/reading.ts';
import { historicalText } from '../domain/request-citations.ts';
import { recallPathPattern, recallRowSchema, type DiscoveryOptions } from './discussion-recall.ts';

type Session = {
  id: string;
  document: string;
  anchor: Anchor;
  createdAt: string;
  turns: (PastTurn & { id: string; createdAt?: string; truncated?: boolean })[];
};
type Input = { session: Session; permissions: CompanionSources; query: string; signal: AbortSignal };
type Book = { id: string; title: string };
interface Ports {
  store: {
    all?(): Promise<Session[]>;
    read(id: string): Promise<Session>;
    memory?(id: string): Promise<HistoryMemory>;
  };
  library: { list?(): Promise<{ items: Book[] }>; info(document: string): Promise<Book> };
  removed(session: string): Promise<boolean>;
  visible(origin: string, document: string): boolean;
  hash(text: string): string;
  matches?(session: Session, round: number, path: string, oid: string): boolean;
  versionVisible?(origin: string, version: string): boolean;
  discovery?(origin: string, permissions: CompanionSources): DiscoveryOptions | undefined;
  archive?: {
    connected?(): boolean;
    recall?(
      query: string,
      session: string,
      explicit: boolean,
      paths: string[] | undefined,
      signal: AbortSignal,
      options: DiscoveryOptions,
    ): Promise<unknown>;
    verifyReview?(rows: { path: string; oid: string }[]): Promise<boolean>;
  };
}

const rows = z.array(recallRowSchema).max(9);
const isoDate = z.iso.date();
type Row = z.infer<typeof recallRowSchema>;
type Hit = Source & { memory: { session: string; round: number }; contentHash: string };
type Ranked = { score: number; hit: Hit };
const revision = /更正|改口|修正|收回|我.{0,6}(?:说错|想错|记错|看错|改变了?看法|不再这么想|改变了?主意)/u;
const generic =
  /我[们的]|你[们的]|当年|以前|过去|之前|过往|历史|最近|上次|那次|当时|回忆|回看|聊天|讨论|对话|聊过|伙伴|记得|为什么|什么|怎么|如何|是否|可以|查找|看看|一下|原话|说过|关于|问题|想法|这个|那个|\b(?:past|discussion|previous|remember|when|what|were|with|from|the)\b/giu;
const normalize = (s: string) => s.normalize('NFKC').toLowerCase();

function keywords(query: string) {
  const terms = new Set<string>();
  for (const part of normalize(query)
    .replace(generic, ' ')
    .match(/\p{Script=Han}+|[\p{L}\p{N}_]+/gu) ?? []) {
    if (part.length < 2) continue;
    terms.add(part);
    if (/^\p{Script=Han}/u.test(part)) {
      for (let i = 1; i < part.length && terms.size < 24; i++) terms.add(part.slice(i - 1, i + 1));
    }
    if (terms.size >= 24) break;
  }
  return [...terms].sort((a, b) => b.length - a.length);
}

function overlap(value: string, terms: string[]) {
  const text = normalize(value);
  return terms.reduce((count, term) => count + Number(text.includes(term)), 0);
}

// Bound the model copy even for very long replies. Retain who spoke, the matching
// passage and old citation markers, without reusing this question's numbers.
function excerpt(value: string, terms: string[], limit: number) {
  if (value.length <= limit) return historicalText(value);
  const text = normalize(value);
  const at = terms.map((term) => text.indexOf(term)).find((offset) => offset >= 0) ?? 0;
  const start = Math.min(value.length - limit, Math.max(0, at - Math.floor(limit / 3)));
  return historicalText(
    (start ? '…' : '') + value.slice(start, start + limit) + (start + limit < value.length ? '…' : ''),
  );
}

function words(question: string, replies: { name: string; text: string }[], terms: string[]) {
  const width = Math.floor(1100 / replies.length);
  return [
    '读者：' + excerpt(question, terms, 450),
    ...replies.map(({ name, text }) => name + '：' + excerpt(text, terms, width)),
  ].join('\n');
}

function permitted(origin: string, document: string, permissions: CompanionSources, ports: Ports) {
  return (origin === document ? permissions.current : permissions.shelf) && ports.visible(origin, document);
}

function localHit(
  session: Session,
  round: number,
  title: string,
  memory: HistoryMemory | undefined,
  origin: string,
  permissions: CompanionSources,
  ports: Ports,
  terms: string[],
): Hit | undefined {
  const turn = session.turns[round - 1];
  if (
    !turn?.id ||
    'personalHighlights' in turn ||
    turn.truncated ||
    turn.state !== 'complete' ||
    turn.action ||
    !turn.question?.trim() ||
    !turn.reply?.trim() ||
    !canReadWithMemory(turn, memory, permissions, origin, { ...session.anchor, text: '' }, (id) =>
      ports.visible(origin, id),
    )
  )
    return;
  const date = (turn.createdAt ?? session.createdAt).slice(0, 10);
  if (!isoDate.safeParse(date).success) return;
  const speeches = turn.speeches;
  if (
    speeches?.length &&
    (speeches.some((speech) => speech.state !== 'complete' || !speech.name?.trim() || !speech.text?.trim()) ||
      speechTranscript(speeches) !== turn.reply)
  )
    return;
  const replies = speeches?.length ? speeches : [{ name: '当时的助理', text: turn.reply }];
  return {
    kind: 'project',
    memory: { session: session.id, round },
    document: session.document,
    path: 'local-discussion/' + session.id + '/' + turn.id,
    locator: '第 ' + round + ' 轮',
    title: `过往讨论 · 《${title}》 · ${date} · 第 ${round} 轮`,
    text: words(turn.question, replies, terms),
    contentHash: ports.hash(JSON.stringify([session.document, turn.id, round, date, turn.question, replies])),
  };
}

// The original record and its clipped, model-facing projection must both match
// on reuse. The projection never stores the query used to select the excerpt.
function fingerprint(source: Source, version: string, ports: Ports) {
  const { memory, path, document, title, locator, text, url } = source;
  return (
    version +
    '.' +
    ports.hash(
      JSON.stringify([version, memory?.session, memory?.round, path, document, title, locator, text, url]),
    )
  );
}

async function localMatches(
  session: Session,
  title: string,
  { session: current, permissions, signal }: Input,
  ports: Ports,
  terms: string[],
  indexed: Row[],
) {
  const bookScore = overlap(title, terms);
  const matches = [];
  let latest = 0;
  for (const [i, turn] of session.turns.entries()) {
    const round = i + 1;
    if (revision.test(turn.question)) latest = round;
    // A nearby round from the index may have been suggested only to supply
    // context for a now-inaccessible match. It cannot rank on its own.
    const known = indexed.find((r) => r.matched && Number(recallPathPattern.exec(r.path)?.[4]) === round);
    const score =
      bookScore +
      overlap(turn.question, terms) * 3 +
      overlap(turn.reply, terms) +
      (known && ports.matches?.(session, round, known.path, known.oid) ? 4 : 0);
    if (score) matches.push({ round, score });
  }
  if (!matches.length || (await ports.removed(session.id))) return [];
  signal.throwIfAborted();
  const memory = await ports.store.memory?.(session.id);
  signal.throwIfAborted();
  const sourceAt = (round: number) =>
    localHit(session, round, title, memory, current.document, permissions, ports, terms);
  const hits: Ranked[] = [];
  for (const { round, score } of matches.sort((a, b) => b.score - a.score || b.round - a.round)) {
    const hit = sourceAt(round);
    if (!hit) continue;
    hits.push({ hit, score });
    if (hits.length === 3) break;
  }
  if (!hits.length) return [];
  // An inaccessible correction must not turn a superseded claim into a fact.
  if (latest > hits[0].hit.memory.round) {
    const correction = sourceAt(latest);
    if (!correction) return [];
    hits.unshift({ hit: correction, score: hits[0].score });
  }
  return hits;
}

function select(hits: Ranked[], previous: Source[]) {
  const selected = new Map<string, Set<number>>();
  const add = ({ session, round }: Hit['memory']) => {
    const group = selected.get(session) ?? new Set<number>();
    if (group.has(round) || group.size >= 3 || (!group.size && selected.size >= 3)) return false;
    group.add(round);
    selected.set(session, group);
    return true;
  };
  for (const source of previous) if (source.memory) add(source.memory);
  let size = previous.reduce((n, source) => n + (source.memory ? Buffer.byteLength(source.text) : 0), 0);
  const result: Hit[] = [];
  for (const { hit } of hits.sort((a, b) => b.score - a.score)) {
    const bytes = Buffer.byteLength(hit.text);
    if (size + bytes > 48_000 || !add(hit.memory)) continue;
    result.push(hit);
    size += bytes;
  }
  const order = [...selected.keys()];
  return result.sort(
    (a, b) =>
      order.indexOf(a.memory.session) - order.indexOf(b.memory.session) || a.memory.round - b.memory.round,
  );
}

function archiveAllowed(path: string, origin: string, permissions: CompanionSources, ports: Ports) {
  const match = recallPathPattern.exec(path);
  if (!match) return false;
  const version = match[2];
  return (
    (origin.startsWith(version) ? permissions.current : permissions.shelf) &&
    (ports.versionVisible?.(origin, version) ?? ports.visible(origin, version))
  );
}

async function discover(input: Input, ports: Ports) {
  const { signal, query, session, permissions } = input;
  const { archive } = ports;
  const groups = new Map<string, Row[]>();
  if (!archive?.recall || archive.connected?.() === false) return groups;
  const scope = ports.discovery?.(session.document, permissions) ?? {};
  const raw = await archive.recall(query, session.id, true, undefined, signal, scope);
  signal.throwIfAborted();
  const found = rows.parse(raw);
  if (
    found.some((row) => row.original !== undefined || row.sha !== found[0].sha) ||
    new Set(found.map((row) => row.path)).size !== found.length
  )
    return groups;
  for (const row of found) {
    const id = recallPathPattern.exec(row.path)?.[3];
    if (!id || session.id === id || !archiveAllowed(row.path, session.document, permissions, ports)) continue;
    const group = groups.get(id) ?? [];
    group.push(row);
    groups.set(id, group);
  }
  return groups.size <= 3 ? groups : new Map<string, Row[]>();
}

// A missing local conversation can be recovered only from independently
// verifiable rounds. A stale or disallowed local copy never falls back here.
async function archivedMatches(input: Input, groups: Map<string, Row[]>, ports: Ports, terms: string[]) {
  const { archive } = ports;
  const { query, session, signal, permissions } = input;
  if (!archive?.recall || !archive.verifyReview || !groups.size) return [];
  const expected: Row[] = [];
  for (const [id, group] of groups) {
    if (
      group.length > 3 ||
      group.filter((r) => r.matched).length !== 1 ||
      group.some((r) => !r.standalone) ||
      (await ports.removed(id))
    )
      continue;
    expected.push(...group);
  }
  if (!expected.length) return [];
  signal.throwIfAborted();
  const scope = ports.discovery?.(session.document, permissions);
  const raw = await archive.recall(
    query,
    session.id,
    true,
    expected.map((r) => r.path),
    signal,
    {
      ...scope,
      matched: expected.filter((r) => r.matched).map((r) => r.path),
    },
  );
  signal.throwIfAborted();
  const verified = rows.parse(raw);
  if (verified.length !== expected.length) return [];
  const hits: Ranked[] = [];
  for (const row of expected) {
    const checked = verified.find((r) => r.path === row.path);
    const match = recallPathPattern.exec(row.path);
    if (
      !match ||
      !checked?.standalone ||
      !checked.original ||
      ports.hash(checked.original) !== row.oid ||
      row.sha !== checked.sha ||
      row.oid !== checked.oid ||
      row.date !== checked.date ||
      row.locator !== checked.locator ||
      row.matched !== checked.matched
    )
      return [];
    const [, title, , id, seq] = match;
    const round = Number(seq);
    const record = standaloneWords(checked.original, round);
    if (!round || !record || (await ports.removed(id))) return [];
    const hit = {
      ...recallSource(row, { ...record, title, date: row.date, round }),
      text: words(record.question, record.replies, terms),
      contentHash: row.oid,
      memory: { session: id, round },
    };
    hits.push({ hit, score: row.matched ? 4 : 1 });
  }
  return hits;
}

export function createReadingMemory(ports: Ports) {
  const { store, library, archive } = ports;
  async function search(input: Input, previous: Source[] = []): Promise<Source[]> {
    const { signal, session, permissions, query } = input;
    signal.throwIfAborted();
    const terms = keywords(query);
    const groups = await discover(input, ports).catch(() => {
      signal.throwIfAborted();
      return new Map<string, Row[]>();
    });
    const sessions = (await store.all?.()) ?? [];
    signal.throwIfAborted();
    const books = library.list
      ? new Map((await library.list()).items.map((b) => [b.id, b.title]))
      : undefined;
    const hits: Ranked[] = [];
    for (const past of sessions) {
      signal.throwIfAborted();
      const indexed = groups.get(past.id) ?? [];
      groups.delete(past.id);
      if (
        past.id === session.id ||
        !past.turns.length ||
        !permitted(session.document, past.document, permissions, ports)
      )
        continue;
      const title = books ? books.get(past.document) : (await library.info(past.document)).title;
      if (!title) continue;
      hits.push(...(await localMatches(past, title, input, ports, terms, indexed)));
    }
    signal.throwIfAborted();
    const remote = await archivedMatches(input, groups, ports, terms).catch(() => {
      signal.throwIfAborted();
      return [];
    });
    signal.throwIfAborted();
    return select([...hits, ...remote], previous).map((hit) => ({
      ...hit,
      contentHash: fingerprint(hit, hit.contentHash, ports),
    }));
  }

  async function valid(
    source: Source,
    origin: string,
    permissions: CompanionSources,
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    try {
      if (source.kind !== 'project' || !source.memory || !source.path || !source.contentHash) return false;
      const { session, round } = source.memory;
      const [version] = source.contentHash.split('.');
      if (
        !version ||
        fingerprint(source, version, ports) !== source.contentHash ||
        (await ports.removed(session))
      )
        return false;
      signal?.throwIfAborted();
      if (source.document) {
        if (!permitted(origin, source.document, permissions, ports)) return false;
        const past = await store.read(session);
        if (past.id !== session || past.document !== source.document) return false;
        const book = await library.info(source.document);
        if (book.id !== source.document) return false;
        signal?.throwIfAborted();
        const memory = await store.memory?.(session);
        const hit = localHit(past, round, book.title, memory, origin, permissions, ports, []);
        return Boolean(
          hit &&
          hit.path === source.path &&
          hit.title === source.title &&
          hit.contentHash === version &&
          !source.url &&
          hit.locator === source.locator,
        );
      }
      const match = recallPathPattern.exec(source.path);
      if (
        !match ||
        match[3] !== session ||
        Number(match[4]) !== round ||
        !archive?.verifyReview ||
        archive.connected?.() === false
      )
        return false;
      if (!archiveAllowed(source.path, origin, permissions, ports)) return false;
      // A local copy may have arrived since discovery. Re-run lookup rather
      // than using an archive-only proof without its local dependencies.
      try {
        if (await store.read(session)) return false;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return false;
      }
      signal?.throwIfAborted();
      return await archive.verifyReview([{ path: source.path, oid: version }]);
    } catch {
      return false;
    } finally {
      signal?.throwIfAborted();
    }
  }
  return { search, valid };
}
