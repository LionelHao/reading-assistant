import { z } from 'zod';
import { canReadWithMemory, type HistoryMemory } from '../domain/agent-history.ts';
import { speechTranscript, type CompanionRun } from '../domain/companions.ts';
import {
  recallIntent,
  recallSource,
  standaloneWords,
  type RecallMaterial,
} from '../domain/discussion-recall.ts';
import type { Anchor, PastTurn, Scope } from '../domain/reading.ts';

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const pathPattern =
  /^20-Areas\/阅读\/书籍\/([\p{L}\p{N} _-]{1,120})-([a-f0-9]{12})\/讨论\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/第(\d{4,9})轮\.md$/u;
const rowSchema = z.strictObject({
  path: z.string().regex(pathPattern),
  date: z.iso.date(),
  oid: sha,
  sha,
  locator: z.string().regex(/^L[1-9]\d*-L[1-9]\d*$/u),
  matched: z.boolean(),
  standalone: z.boolean(),
  reason: z.string().max(100).optional(),
  original: z.string().max(16_000).optional(),
});
type Row = z.infer<typeof rowSchema>;
export { rowSchema as recallRowSchema, pathPattern as recallPathPattern };
type Session = {
  id: string;
  document: string;
  anchor: Anchor;
  updatedAt: string;
  createdAt: string;
  turns: (PastTurn & { id: string; createdAt?: string; truncated?: boolean })[];
};
export interface DiscoveryOptions {
  reflection?: boolean;
  from?: string;
  to?: string;
  marks?: string[];
  preferred?: string[];
  priority?: { session: string; round: number }[];
  exclude?: string[];
  allowVersions?: string[];
  denyVersions?: string[];
  matched?: string[];
}
interface Ports {
  find(
    query: string,
    session: string,
    explicit: boolean,
    paths: string[] | undefined,
    signal: AbortSignal,
    options?: DiscoveryOptions,
  ): Promise<unknown>;
  read(session: string): Promise<Session | undefined>;
  memory?(session: string): Promise<HistoryMemory | undefined>;
  removed(session: string): Promise<boolean>;
  visible(origin: string, document: string): boolean;
  versionVisible(origin: string, version: string): boolean;
  matches(session: Session, round: number, path: string, oid: string): boolean;
  hash(text: string): string;
  nonce(): string;
}
interface Input {
  current: Session;
  question: string;
  scope: Scope | null;
  companions: CompanionRun;
  choice?: { token: string; approved: boolean; selected?: string[] };
  discovery?: DiscoveryOptions;
  contextKey?: string;
  signal: AbortSignal;
}
interface Candidate {
  session: string;
  document?: string;
  version: string;
  title: string;
  rows: Row[];
  material: RecallMaterial[];
}
type Selection = { id: string; rows: Row[] };
type Binding = { token: string; expires: number; fingerprint: string; groups: Selection[] };

function locator({ path, sha, oid, date, matched, standalone, locator }: Row) {
  return { path, sha, oid, date, matched, standalone, locator };
}

function chosen(offer: Binding, selected: string[] | undefined) {
  // Only the legacy one-session card can authorize without an item selection.
  if (selected === undefined && offer.groups.length === 1) return offer.groups[0].rows;
  if (!selected?.length || selected.length > 3 || new Set(selected).size !== selected.length)
    throw new Error(expired);
  const groups = offer.groups.filter((group) => selected.includes(group.id));
  if (groups.length !== selected.length) throw new Error(expired);
  return groups.flatMap((group) => group.rows);
}

function preview(candidate: Candidate, id: string) {
  const { title, rows, material } = candidate;
  return {
    id,
    title,
    partners: [...new Set(material.flatMap(({ record }) => record.replies.map((r) => r.name)))],
    rounds: rows.map((row) => ({ round: Number(pathPattern.exec(row.path)?.[4]), date: row.date })),
    reason: rows.find((row) => row.matched)?.reason,
  };
}

const expired = '这次回看已失效，原话未发送。请重新提问。';

function signature(input: Input) {
  const { current, question, companions } = input;
  return JSON.stringify([
    current.id,
    current.document,
    current.updatedAt,
    current.turns.at(-1)?.id,
    current.turns.length,
    question,
    companions.profiles.map((p) => [p.id, p.name, p.version]),
    companions.mode,
    companions.preferences.sources,
    input.contextKey,
    input.discovery,
  ]);
}

function localWords(
  session: Session,
  row: Row,
  round: number,
  input: Input,
  ports: Ports,
  memory?: HistoryMemory,
) {
  const turn = session.turns[round - 1];
  if (
    !turn ||
    turn.state !== 'complete' ||
    turn.truncated ||
    turn.action ||
    !turn.question.trim() ||
    !turn.reply.trim() ||
    (turn.createdAt ?? session.createdAt).slice(0, 10) !== row.date ||
    !canReadWithMemory(
      turn,
      memory,
      input.companions.preferences.sources,
      input.current.document,
      input.current.anchor,
      (id) => ports.visible(input.current.document, id),
    ) ||
    !ports.matches(session, round, row.path, row.oid)
  )
    return;
  const speeches = turn.speeches;
  if (
    speeches?.length &&
    (speeches.some((s) => s.state !== 'complete') || speechTranscript(speeches) !== turn.reply)
  )
    return;
  const replies = speeches?.length
    ? speeches.map(({ partnerId, name, text }) => ({ partnerId, name, text }))
    : [{ name: '当时的助理', text: turn.reply }];
  return { question: turn.question, replies };
}

async function select(rows: Row[], input: Input, ports: Ports, approved: boolean) {
  const { current, signal, companions } = input;
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const folder = row.path.slice(0, row.path.lastIndexOf('/'));
    const group = groups.get(folder) ?? [];
    group.push(row);
    groups.set(folder, group);
  }
  if (groups.size > 3 || new Set(rows.map((row) => row.sha)).size > 1) throw new Error(expired);
  const found: Candidate[] = [];
  for (const group of groups.values()) {
    signal.throwIfAborted();
    const match = pathPattern.exec(group[0].path);
    if (!match || group.length > 3 || group.filter((r) => r.matched).length !== 1) continue;
    const [, title, version, id] = match;
    if (current.id === id || (await ports.removed(id))) continue;
    const scope = input.discovery;
    if (
      scope?.exclude?.includes(id) ||
      scope?.denyVersions?.includes(version) ||
      (scope?.allowVersions && !scope.allowVersions.includes(version)) ||
      group.some((row) => (scope?.from && row.date < scope.from) || (scope?.to && row.date > scope.to))
    )
      continue;
    if (group.some((row) => row.sha !== group[0].sha)) continue;
    const same = current.document.startsWith(version);
    if (!(same ? companions.preferences.sources.current : companions.preferences.sources.shelf)) continue;
    const local = await ports.read(id);
    if (local) {
      if (
        local.id !== id ||
        !local.document.startsWith(version) ||
        same !== (local.document === current.document) ||
        !ports.visible(current.document, local.document)
      )
        continue;
    } else if (!ports.versionVisible(current.document, version)) continue;
    const memory = local ? await ports.memory?.(id) : undefined;
    const candidate: Candidate = {
      session: id,
      document: local?.document,
      version,
      title,
      rows: [],
      material: [],
    };
    for (const row of group) {
      const round = Number(pathPattern.exec(row.path)?.[4]);
      if (!round || candidate.rows.some((entry) => entry.path === row.path)) continue;
      const words = local
        ? localWords(local, row, round, input, ports, memory)
        : row.standalone && row.original && ports.hash(row.original) === row.oid
          ? standaloneWords(row.original, round)
          : undefined;
      if (!words && (approved || local || !row.standalone)) continue;
      if (words) {
        const record = { title, date: row.date, round, ...words };
        if (JSON.stringify(record).length > 6400) continue;
        candidate.material.push({ record, source: recallSource(row, record) });
      }
      candidate.rows.push(row);
    }
    // A later, unreadable correction must not turn an earlier statement into
    // the reader's apparent last word. Drop the group instead of shortening it.
    if (candidate.rows.length === group.length && !found.some((c) => c.session === id)) found.push(candidate);
  }
  return found;
}

export function createRecallGate(ports: Ports) {
  const pending = new Map<string, Binding>();
  const skipped = new Map<string, string[]>();
  function dismiss(id: string, token?: string) {
    const offer = pending.get(id);
    if (!offer || (token !== undefined && token !== offer.token)) return false;
    return pending.delete(id);
  }

  async function prepare(input: Input): Promise<Decision> {
    const { current, question, choice, signal, companions } = input;
    const id = current.id;
    const offer = pending.get(id);
    pending.delete(id);
    const intent = recallIntent(question, input.scope, input.discovery?.reflection);
    const explicit = intent === 'explicit';
    const unavailable = (message: string) => {
      if (!explicit) return {};
      // A question about a previous turn in this very thread can still be
      // answered from its ordinary visible history.
      return !current.turns.length || input.scope ? { unavailable: message } : { note: message };
    };
    const fingerprint = ports.hash(signature(input));
    if (choice) {
      if (
        !intent ||
        !offer ||
        choice.token !== offer.token ||
        offer.expires <= Date.now() ||
        fingerprint !== offer.fingerprint
      )
        throw new Error(expired);
      if (!choice.approved) {
        skipped.set(
          id,
          offer.groups.map((group) => group.rows[0].path.split('/').slice(0, -1).join('/') + '/'),
        );
        return { note: '本次未回看过往讨论。' };
      }
    }
    if (!intent) return {};
    const { sources } = companions.preferences;
    if (!sources.shelf && (!sources.current || input.discovery?.reflection))
      return unavailable('本轮未获准查阅相关书籍的过往讨论。');
    const query = [...(question + (input.scope || explicit ? '' : '\n' + current.anchor.text.slice(0, 220)))]
      .slice(0, 800)
      .join('')
      .trim();
    const expected = choice && offer ? chosen(offer, choice.selected) : undefined;
    const paths = expected?.map((entry) => entry.path);
    const options = input.discovery && {
      ...input.discovery,
      ...(expected && { matched: expected.filter((r) => r.matched).map((r) => r.path) }),
    };
    let candidates: Candidate[];
    try {
      const raw = await ports.find(query, id, explicit, paths, signal, options);
      signal.throwIfAborted();
      const rows = z.array(rowSchema).max(9).parse(raw);
      if (!paths && rows.some((row) => row.original !== undefined)) throw new Error('候选格式无效。');
      if (
        expected &&
        (rows.length !== expected.length ||
          expected.some(
            (r) => !rows.some((row) => JSON.stringify(locator(row)) === JSON.stringify(locator(r))),
          ))
      )
        throw new Error(expired);
      candidates = await select(rows, input, ports, Boolean(choice));
      signal.throwIfAborted();
      if (!candidates.length && !choice)
        return unavailable(
          rows.length
            ? '没有可在当前权限下核实的过往讨论。'
            : input.discovery?.reflection
              ? '所选时段没有找到合适的讨论。可以调整日期或标记一场想接着聊的讨论。'
              : '没有找到匹配的过往讨论。可以换一个当时用过的词再试。',
        );
    } catch {
      signal.throwIfAborted();
      if (choice) throw new Error(expired);
      return unavailable('暂时无法读取过往讨论，请检查个人知识库索引。');
    }
    if (expected) {
      // Return material in the same order as the consent card, independent of index ranking.
      const all = candidates.flatMap((c) => c.material);
      if (all.length !== expected.length) throw new Error(expired);
      const material = expected.map((row) => {
        const item = all.find((m) => m.source.path === row.path);
        if (!item) throw new Error(expired);
        return item;
      });
      for (const c of candidates) if (await ports.removed(c.session)) throw new Error(expired);
      if (new TextEncoder().encode(JSON.stringify(material.map((m) => m.record))).length > 48000)
        throw new Error('所选旧话过长，请减少场次后重新确认。');
      const origins = candidates.map(({ session, document, version, rows }) => ({
        session,
        document,
        version,
        rows: rows.map(locator),
      }));
      // A local answer may paraphrase a third book even if the reader only
      // selected this one session. Recheck the entire turn before each speaker.
      async function stillReadable() {
        for (const origin of origins) {
          signal.throwIfAborted();
          const session = await ports.read(origin.session);
          if (!session && !origin.document) continue;
          if (!session || session.id !== origin.session || session.document !== origin.document) return false;
          const memory = await ports.memory?.(origin.session);
          for (const row of origin.rows) {
            const round = Number(pathPattern.exec(row.path)?.[4]);
            if (!round || !localWords(session, row, round, input, ports, memory)) return false;
          }
        }
        return true;
      }
      return { approved: { material, explicit, origins, sha: expected[0].sha, stillReadable } };
    }
    const declined = skipped.get(id);
    if (!explicit && declined)
      candidates = candidates.filter((c) => !declined.some((folder) => c.rows[0].path.startsWith(folder)));
    if (!candidates.length) return {};
    const token = ports.nonce();
    for (const [key, entry] of pending) if (entry.expires <= Date.now()) pending.delete(key);
    const groups = candidates.map((c) => ({ id: ports.nonce(), rows: c.rows.map(locator) }));
    pending.set(id, { token, expires: Date.now() + 300_000, fingerprint, groups });
    const entries = candidates.map((c, i) => preview(c, groups[i].id));
    return {
      recallOffer: {
        token,
        title: entries[0].title,
        rounds: entries[0].rounds,
        partners: companions.profiles.map((p) => p.name),
        ...((entries.length > 1 || input.discovery?.reflection) && { groups: entries }),
      },
    };
  }
  return { prepare, dismiss };
}

export interface ApprovedRecall {
  stillReadable(): Promise<boolean>;
  material: RecallMaterial[];
  explicit: boolean;
  sha: string;
  origins: { session: string; document?: string; version: string; rows: ReturnType<typeof locator>[] }[];
}
interface Decision {
  approved?: ApprovedRecall;
  note?: string;
  unavailable?: string;
  recallOffer?: {
    token: string;
    title: string;
    partners: string[];
    rounds: { round: number; date: string }[];
    groups?: ReturnType<typeof preview>[];
  };
}
