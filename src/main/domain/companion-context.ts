import { historicalText } from './request-citations.ts';
import { speechTranscript, type CompanionSources } from './companions.ts';
import type { Anchor, PastTurn, Scope, Source } from './reading.ts';
import { citationNumbers } from '../../shared/citations.js';

export function hasNotes(sources: CompanionSources) {
  return sources.work || sources.viewpoints || sources.daily || sources.inbox;
}

/** Mirror the host's pre-query filter at the evidence and old-message boundaries. */
export function allowedNote(source: Source, sources: CompanionSources) {
  if (source.memory || source.kind !== 'project' || !source.path) return false;
  const scope = noteScope(source.path);
  return scope !== undefined && sources[scope];
}

export type NoteScope = Exclude<keyof CompanionSources, 'current' | 'shelf'>;

/** Listings and excerpts must classify a note with the same rules. */
export function noteScope(path: string): NoteScope | undefined {
  if (
    !path.includes('/') ||
    path.includes('\\') ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return;
  return noteFolderScope(path.slice(0, path.lastIndexOf('/')));
}

export function noteFolderScope(folder: string): NoteScope | undefined {
  const path = folder + '/';
  if (path.startsWith('Daily/')) return 'daily';
  if (path.startsWith('00-Inbox/')) return 'inbox';
  if (path.startsWith('20-Areas/个人作品/')) return;
  if (/^(?:20-Areas|10-Projects\/[^/]+)\/观点\//u.test(path)) return 'viewpoints';
  // Work notes do not grant access to a second copy of the shelf or another discussion.
  if (/^(?:20-Areas\/阅读\/(?:书籍|长期问题|思想回顾)|10-Projects\/[^/]+\/讨论)\//u.test(path)) return;
  return 'work';
}

/** A planner can narrow automatic access, never turn a disabled source back on. */
export function narrowScope(scope: Scope, sources?: CompanionSources): Scope {
  if (!sources || scope === 'selection') return scope;
  if (scope === 'projects') return hasNotes(sources) ? scope : 'selection';
  if (scope === 'other') return sources.shelf ? scope : 'selection';
  if (scope === 'all' && hasNotes(sources)) return sources.shelf || sources.current ? 'all' : 'projects';
  if (scope !== 'current' && sources.shelf) return sources.current ? 'shelf' : 'other';
  return sources.current ? 'current' : 'selection';
}

export function canReadTurn(
  turn: PastTurn,
  sources: CompanionSources,
  origin: string,
  anchor: Anchor,
  visible: (id: string) => boolean,
  validMemory?: (source: Source) => boolean,
) {
  if (turn.action === 'recall') return false;
  if (turn.focusDocuments?.some((id) => (id === origin ? !sources.current : !sources.shelf || !visible(id))))
    return false;
  const evidence = turn.sources ?? [];
  if ([...citationNumbers(turn.reply)].some((n) => !evidence.some((source) => source.number === n)))
    return false;
  // Omit the whole turn if one of its inputs is no longer permitted. An answer can
  // paraphrase a retrieved passage even when the citation itself has been removed.
  return evidence.every((source) => {
    if (source.memory) return validMemory?.(source) === true;
    if (source.kind === 'web') return true;
    if (source.kind === 'project') return allowedNote(source, sources);
    if (source.kind !== 'library' || !source.document) return false;
    if (source.document !== origin) return sources.shelf && visible(source.document);
    return sources.current || (Boolean(anchor.text) && source.text === anchor.text);
  });
}

interface Exchange {
  round: number;
  question: string;
  reply: string;
  action?: PastTurn['action'];
}

const digits = '零一二三四五六七八九';
function roundNumber(value: string) {
  if (/^\d+$/u.test(value)) return Number(value);
  const [tens, units] = value.split('十');
  if (units === undefined) return digits.indexOf(tens);
  return (tens ? digits.indexOf(tens) : 1) * 10 + digits.indexOf(units);
}

function requestedRounds(question: string) {
  const matches = question
    .normalize('NFKC')
    .replace(
      /第([0-9零一二三四五六七八九十]+)(?=[、和或与,]\s*第?[0-9零一二三四五六七八九十]+轮)/gu,
      '第$1轮',
    )
    .matchAll(/(?:第\s*([0-9零一二三四五六七八九十]+)\s*轮|\bround\s+(\d+))/giu);
  return new Set([...matches].map((match) => roundNumber(match[1] ?? match[2])));
}

function relevance(question: string, rows: Exchange[]) {
  const terms = [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(question)]
    .filter((word) => word.isWordLike && word.segment.length >= 2)
    .slice(0, 24)
    .map((word) => word.segment);
  const requested = requestedRounds(question);
  return rows
    .map((row, index) => ({
      row,
      requested: requested.has(row.round),
      score: requested.has(row.round)
        ? 100
        : index >= rows.length - 2
          ? 50
          : terms.filter((word) => row.question.includes(word) || row.reply.includes(word)).length,
    }))
    .sort((a, b) => b.score - a.score || b.row.round - a.row.round);
}

const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const inputBudget = 96_000;
const reserved = 24_000;

function excerpt(value: string, length: number) {
  if (value.length <= length * 2) return value;
  return value.slice(0, length) + '〔中段省略〕' + value.slice(-length);
}

/** Limit serialized bytes conservatively, reserving room for instructions, evidence,
 * persona, and output. Never renumber missing, interrupted, or omitted rounds. */
export function discussionWindow(
  turns: PastTurn[],
  question: string,
  allowed: (turn: PastTurn) => boolean,
  fixedInput: unknown,
) {
  const rows: Exchange[] = [];
  for (const [index, turn] of turns.entries()) {
    if (!allowed(turn)) continue;
    // A failed second speaker does not invalidate an already committed first speaker.
    const reply = turn.speeches?.length
      ? speechTranscript(turn.speeches.filter((speech) => speech.state === 'complete'))
      : turn.state === 'complete'
        ? turn.reply
        : '';
    if (!reply) continue;
    rows.push({
      round: index + 1,
      question: historicalText(turn.question),
      reply: historicalText(reply),
      ...(turn.action && { action: turn.action }),
    });
  }
  const budget = Math.max(0, inputBudget - reserved - bytes(fixedInput));
  const history: Exchange[] = [];
  const excerpts: number[] = [];
  if (bytes(rows) <= budget) history.push(...rows);
  else {
    let left = budget;
    for (const { row, requested } of relevance(question, rows)) {
      let selection = row;
      if (requested && bytes(row) + 1 > left && left > 1024) {
        const length = Math.floor((left - 512) / 24);
        selection = { ...row, question: excerpt(row.question, length), reply: excerpt(row.reply, length) };
      }
      const size = bytes(selection) + 1;
      if (size > left) continue;
      history.push(selection);
      if (selection !== row) excerpts.push(row.round);
      left -= size;
    }
    history.sort((a, b) => a.round - b.round);
  }
  const historyCoverage =
    [
      history.length < turns.length &&
        `本轮仅回看了 ${history.length}/${turns.length} 轮。超出预算、未完成或失去授权的内容已跳过。可指定第几轮回读。`,
      excerpts.length && `第 ${excerpts.join('、')} 轮仅回读首尾片段。`,
    ]
      .filter(Boolean)
      .join(' ') || undefined;
  return { history, historyCoverage };
}
