import { randomUUID } from 'node:crypto';
import { requireCurrent, requireEditable, replaceSelection } from '../domain/writing.ts';
import type { Work, Turn } from './writing-input.ts';

const now = () => new Date().toISOString();

function record(work: Work) {
  const { version, title, body, phase, revisions } = work;
  if (revisions.at(-1)?.version !== version)
    revisions.push({ version, title, body, phase, createdAt: now() });
}
export function newWork(title: string, projectId: string | null, idea: string, body = ''): Work {
  const work: Work = {
    id: randomUUID(),
    title: title.trim() || '未命名作品',
    projectId,
    idea,
    body,
    version: 1,
    phase: body ? 'draft' : 'idea',
    updatedAt: now(),
    editing: false,
    protectedText: [],
    turns: [],
    materials: [],
    revisions: [],
    undo: [],
  };
  if (body) record(work);
  return work;
}

// A burst of autosaves is one author edit. Each write still advances the compare-and-swap version.
export function editWork(w: Work, title: string, body: string, checkpoint: boolean, undoing = false) {
  requireEditable(w);
  title = title.trim() || '未命名作品';
  if (title !== w.title || body !== w.body) {
    if (!w.editing && !undoing && (w.body || w.idea || w.title !== '未命名作品')) {
      record(w);
      w.undo.push(w.version);
    }
    w.phase = body.trim() ? (w.body.trim() ? 'editing' : 'draft') : 'idea';
    w.body = body;
    w.title = title;
    w.version++;
    w.editing = true;
    w.protectedText = w.protectedText.filter((text) => body.includes(text));
  }
  if (checkpoint) {
    if (w.editing || w.body) record(w);
    w.editing = false;
  }
}
export function applyTurn(work: Work, turn: Turn) {
  requireCurrent(work, turn.version);
  if (turn.state !== 'complete' || turn.applied || turn.rejected) throw Error('本次改稿已处理或未完成。');
  const body = replaceSelection(work, turn.selection, turn.reply, work.protectedText);
  editWork(work, work.title, body, true);
  turn.applied = true;
}
export function restoreWork(work: Work, key: string, op: 'restore' | 'branch' | 'undo') {
  const version = op === 'undo' ? work.undo.pop()?.toString() : key;
  const revision = work.revisions.find((r) => String(r.version) === version);
  if (!revision) throw Error('没有找到这篇作品的指定版本。');
  if (op === 'branch')
    return newWork(revision.title.slice(0, 152) + ' · 另一稿', work.projectId, '', revision.body);
  editWork(work, revision.title, revision.body, true, op === 'undo');
  return work;
}
export function setPhase(work: Work, op: 'finalize' | 'revise') {
  if (op === 'finalize') {
    requireEditable(work);
    if (!work.body.trim() || /[\r\n]/u.test(work.title)) throw Error('请先写好单行标题和正文。');
    record(work);
    work.phase = 'final';
  } else {
    if (work.phase !== 'published' && work.phase !== 'final') throw Error('这篇作品尚未定稿。');
    work.phase = 'editing';
    work.undo = [];
  }
  work.editing = false;
  work.version++;
  record(work);
}
