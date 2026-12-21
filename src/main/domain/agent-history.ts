import { allowedNote, canReadTurn } from './companion-context.ts';
import { speechTranscript, type CompanionSources } from './companions.ts';
import type { Anchor, Evidence, PastTurn, Source } from './reading.ts';
import { historicalText } from './request-citations.ts';

type Note = 'work' | 'viewpoints' | 'daily' | 'inbox';
export type HistoryDependency = Note | { document: string } | { memory: string };

export function memoryKey(source: Source) {
  return JSON.stringify([source.memory?.session, source.memory?.round, source.contentHash]);
}
type Dependencies = Record<string, HistoryDependency[]>;
export interface HistoryMemory {
  [key: string]: Evidence[] | Dependencies | undefined;
  dependencies?: Dependencies;
}
type HistoricalTurn = PastTurn & { id?: string };

interface HistoryRun {
  item: { id: string };
  anchor: Anchor;
  history: HistoricalTurn[];
  portable?: { allowsDocument?(origin: string, document: string): boolean };
  signal: AbortSignal;
  validMemory?: (source: Source) => boolean;
  validDependency?: (key: string) => boolean;
}

interface Round {
  round: number;
  question?: string;
  reply?: string;
  sources: Evidence[];
}

// Preserve the existing discussion envelope of 96 KB with 24 KB reserved for this turn.
const budget = 72_000;
const compressionBudget = 180_000;
const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

const noteKinds: Note[] = ['work', 'viewpoints', 'daily', 'inbox'];
const none = { current: false, shelf: false, work: false, viewpoints: false, daily: false, inbox: false };

function turnMaterials(turn: HistoricalTurn, memory: HistoryMemory | undefined) {
  const local = turn.id && memory && Object.hasOwn(memory, turn.id) ? memory[turn.id] : undefined;
  // Public citation markers contain no old conversation text. Only the private
  // snapshot can supply the actual excerpt after its origin has been verified.
  const stored = Array.isArray(local) ? local : [];
  const publicSources = (turn.sources ?? []).filter(
    (s) => !s.memory || !stored.some((m) => m.memory && memoryKey(m) === memoryKey(s)),
  );
  return [...publicSources, ...stored];
}

function inherited(turn: HistoricalTurn, memory: HistoryMemory | undefined) {
  return (turn.id && memory?.dependencies?.[turn.id]) || [];
}

// Keep a conservative dependency on data the model saw, even if the answer didn't
// quote it. A later revocation may hide an unrelated reply but never its original.
function dependencies() {
  const notes = new Set<Note>();
  const documents = new Set<string>();
  const memories = new Set<string>();
  return {
    inputs(sources: Evidence[], origin: string, anchor: Anchor) {
      for (const source of sources) {
        if (source.memory) memories.add(memoryKey(source));
        else if (source.kind === 'project') {
          const kind = noteKinds.find((key) => allowedNote(source, { ...none, [key]: true }));
          if (kind) notes.add(kind);
        } else if (source.kind === 'library' && source.document) {
          if (source.document !== origin || !anchor.text || source.text !== anchor.text) {
            documents.add(source.document);
          }
        }
      }
    },
    answer(turn: HistoricalTurn, memory: HistoryMemory | undefined) {
      for (const id of turn.focusDocuments ?? []) documents.add(id);
      for (const input of inherited(turn, memory)) {
        if (typeof input === 'string') notes.add(input);
        else if ('memory' in input) memories.add(input.memory);
        else documents.add(input.document);
      }
    },
    list: (): HistoryDependency[] => [
      ...notes,
      ...[...documents].map((document) => ({ document })),
      ...[...memories].map((memory) => ({ memory })),
    ],
  };
}

export function turnDependencies(
  turn: HistoricalTurn,
  memory: HistoryMemory | undefined,
  origin: string,
  anchor: Anchor,
) {
  const used = dependencies();
  used.inputs(turnMaterials(turn, memory), origin, anchor);
  used.answer(turn, memory);
  return used.list();
}

export function canReadWithMemory(
  turn: HistoricalTurn,
  memory: HistoryMemory | undefined,
  permissions: CompanionSources,
  origin: string,
  anchor: Anchor,
  visible: (document: string) => boolean,
  validMemory?: (source: Source) => boolean,
  validDependency?: (key: string) => boolean,
) {
  return (
    inherited(turn, memory).every((input) =>
      typeof input === 'string'
        ? noteKinds.includes(input) && permissions[input]
        : 'memory' in input
          ? validDependency?.(input.memory) === true
          : input.document === origin
            ? permissions.current
            : permissions.shelf && visible(input.document),
    ) &&
    canReadTurn(
      { ...turn, reply: '', sources: turnMaterials(turn, memory) },
      permissions,
      origin,
      anchor,
      visible,
      validMemory,
    )
  );
}

// Match the model-facing search result. Paths, sync URLs and internal document
// IDs stay with the host for permissions and click-through to the right version.
function modelExcerpt(source: Evidence): Evidence {
  const { number, kind, title, text, page, locator, sectionPath, retrievedAt, publishedAt } = source;
  return { number, kind, title, text, page, locator, sectionPath, retrievedAt, publishedAt };
}

function authorizedRounds(run: HistoryRun, memory: HistoryMemory | undefined, permissions: CompanionSources) {
  const origin = run.item.id;
  const visible = (id: string) => run.portable?.allowsDocument?.(origin, id) ?? true;

  const rows: Round[] = [];
  const originals = new Map<number, Evidence[]>();
  const used = dependencies();
  for (const [index, turn] of run.history.entries()) {
    // Old one-shot approvals carry no persistent, independently verifiable locator.
    if (turn.action === 'recall') continue;
    const byNumber = new Map<number, Evidence>();
    const readable = canReadWithMemory(
      turn,
      memory,
      permissions,
      origin,
      run.anchor,
      visible,
      run.validMemory,
      run.validDependency,
    );
    for (const source of turnMaterials(turn, memory)) {
      if (
        !readable &&
        !canReadTurn(
          { ...turn, reply: '', sources: [source], focusDocuments: undefined },
          permissions,
          origin,
          run.anchor,
          visible,
          run.validMemory,
        )
      )
        continue;
      // Anchor surroundings locate a selection on screen, but were never part of the excerpt.
      const excerpt = { ...source };
      delete excerpt.sourcePrefix;
      delete excerpt.sourceSuffix;
      byNumber.set(source.number, excerpt);
    }
    const sources = [...byNumber.values()].sort((a, b) => a.number - b.number);
    const row: Round = { round: index + 1, sources: sources.map(modelExcerpt) };
    // A reply may reproduce an uncited source. Preserve other authorized originals
    // independently, without using a missing citation number as a permission test.
    if (readable) {
      const reply = turn.speeches?.length
        ? speechTranscript(turn.speeches.filter((speech) => speech.state === 'complete'))
        : turn.state === 'complete'
          ? turn.reply
          : '';
      if (reply) {
        used.answer(turn, memory);
        row.question = historicalText(turn.question);
        row.reply = historicalText(reply);
      }
    }
    if (row.reply || sources.length) {
      used.inputs(sources, origin, run.anchor);
      rows.push(row);
      originals.set(row.round, sources);
    }
  }
  return { rows, originals, dependencies: used.list() };
}

function compressionInput(older: Round[]) {
  const full = JSON.stringify(older);
  if (bytes(full) <= compressionBudget) return { text: full, incomplete: false };

  // Give each question and each individual source a chance to survive. A simple
  // tail slice would lose both the initial conditions and early project names.
  let excerpts = older.flatMap(({ round, question, reply, sources }) => [
    { round, question, reply },
    ...sources.map(({ number, title, text }) => ({ round, number, title, text })),
  ]);
  let width = 65_536;
  for (;;) {
    const text = JSON.stringify({ incomplete: true, excerpts }, (_, field: unknown) =>
      typeof field === 'string' && field.length > 2 * width
        ? field.slice(0, width) + '…' + field.slice(-width)
        : field,
    );
    if (bytes(text) <= compressionBudget) return { text, incomplete: true };
    if (width > 32) width /= 2;
    // Even the list of short excerpts may exceed the limit. Spread the remaining
    // space across the full span, retaining the first and last entries.
    else excerpts = excerpts.filter((_, index) => index === 0 || (excerpts.length - 1 - index) % 2 === 0);
  }
}

/** Only this invocation holds the authorized projection and its summary.
 * Reopening a session or retrying always checks the current permissions again. */
export async function prepareHistory(
  run: HistoryRun,
  memory: HistoryMemory | undefined,
  permissions: CompanionSources,
  compress: (text: string) => Promise<string>,
) {
  run.signal.throwIfAborted();
  const { rows, originals, dependencies } = authorizedRounds(run, memory, permissions);
  const find = (round: number) => rows.find((row) => row.round === round);
  const access = {
    dependencies,
    recall: (round: number) => JSON.stringify(find(round)) ?? '',
    sources: (round: number) => originals.get(round)?.map((source) => ({ ...source })) ?? [],
  };
  const context = JSON.stringify(rows);
  if (bytes(context) <= budget) return { ...access, context, compressed: false };

  // Keep the last two rounds verbatim unless they alone would crowd out the summary.
  let cutoff = Math.max(1, rows.length - 2);
  while (cutoff < rows.length && bytes(JSON.stringify(rows.slice(cutoff))) > budget - 12_000) cutoff++;
  const older = rows.slice(0, cutoff);
  const { text, incomplete } = compressionInput(older);
  const summary = (await compress(text)).trim();
  run.signal.throwIfAborted();
  const summarizedRounds = older.map((row) => row.round);
  const recent = rows.slice(cutoff);
  let compact = JSON.stringify({ summarizedRounds, summary: historicalText(summary), recent, incomplete });
  if (!summary || bytes(compact) > budget) {
    compact = JSON.stringify({ summarizedRounds, recent, incomplete: true });
    if (bytes(compact) > budget) {
      compact = JSON.stringify({
        roundRange: [older[0].round, older.at(-1)?.round],
        recent,
        incomplete: true,
      });
    }
  }
  return { ...access, context: compact, compressed: true };
}
