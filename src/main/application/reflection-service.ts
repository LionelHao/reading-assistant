import { changeRecords, saveReview, affectedRecords, removeSource } from '../domain/reflection-records.ts';
import type { ReflectionState, ReviewSource } from '../domain/reflection-records.ts';
import { appendResearch, changeResearch } from '../domain/research-records.ts';
import type { ResearchAppend, ResearchProject } from '../domain/research.ts';
import {
  changeSchema,
  deletionSchema,
  id,
  researchAppendSchema,
  researchCommandSchema,
  reviewSchema,
  validated,
} from './reflection-input.ts';

interface Storage {
  read(): ReflectionState;
  hints(): Pick<ReflectionState, 'marks' | 'removed'>;
  commit(before: ReflectionState, next: ReflectionState, deletedSession?: string): void;
  prepareDeletion(session: string, questions: string[], reviews: string[], revision: number): void;
  pendingDeletions(): { session: string; questions: string[]; reviews: string[] }[];
  cancelDeletion(session: string): void;
  revision(): number;
  receiptFor(path: string): string | null;
  recordReceipt(path: string, oid: string): void;
  close(): void;
}
type File = { path: string; content: string };
export interface ReflectionPublisher {
  publishReflection(
    input: File & { expected: string | null; allowed: () => Promise<boolean> },
  ): Promise<unknown>;
}
type VerifySources = (sources: ReviewSource[]) => Promise<boolean>;
type Ticket = { token: string; revision: number; expires: number };
type DeletionLock = { selection?: string; questions: Set<string>; reviews: Set<string> };

function dependencies(state: ReflectionState, session: string) {
  const impact = affectedRecords(state, session);
  const questions = new Set(impact.questions.map((q) => q.id));
  const reviews = new Set(impact.reviews.map((r) => r.id));
  for (const project of state.research)
    if (project.editions.some((edition) => reviews.has(edition.reviewId))) questions.add(project.questionId);
  return { questions, reviews };
}

function filesFor(state: ReflectionState) {
  const files: (File & { sources: ReviewSource[]; kind: 'questions' | 'reviews' })[] = [];
  // Deliberate projections: even a confirmed link never exports the private
  // discussion or its locator with a long-term question.
  if (state.settings.questions) {
    const eligible = new Set(state.questions.filter((q) => !q.invalid.length).map((q) => q.id));
    for (const q of state.questions) {
      if (!eligible.has(q.id)) continue;
      const { id, title, versions } = q;
      const parents = q.parents.flatMap((parent, i) =>
        eligible.has(parent) ? [{ id: parent, version: q.parentVersions[i] }] : [],
      );
      const related = q.related.filter((other) => eligible.has(other));
      const content = JSON.stringify({ schema: 1, id, title, versions, parents, related }, null, 2) + '\n';
      files.push({ kind: 'questions', path: '20-Areas/阅读/长期问题/' + id + '.json', content, sources: [] });
    }
  }
  if (state.settings.reviews) {
    for (const review of state.reviews) {
      if (review.state !== 'complete' || review.invalid.length) continue;
      const { id, createdAt, prompt, reply } = review;
      const sources = review.sources.map(({ title, round, number, date }) => ({
        title,
        round,
        number,
        date,
      }));
      const content = JSON.stringify({ schema: 1, id, createdAt, prompt, reply, sources }, null, 2) + '\n';
      files.push({
        kind: 'reviews',
        path: '20-Areas/阅读/思想回顾/' + id + '.json',
        content,
        sources: review.sources,
      });
    }
  }
  return files;
}

export function reflectionService(storage: Storage, nonce: () => string, publisher?: ReflectionPublisher) {
  let closed = false,
    publishing = false;
  const previews = new Map<string, Ticket>();
  const deleting = new Map<string, DeletionLock>();
  let pending: (Ticket & { files: ReturnType<typeof filesFor> }) | undefined;
  const ticket = (state: ReflectionState) => ({
    token: nonce(),
    revision: state.revision,
    expires: Date.now() + 300_000,
  });
  function current(t: Ticket, token: string) {
    return !closed && t.token === token && t.expires > Date.now() && t.revision === storage.revision();
  }
  const initial = storage.read();
  if (initial.reviews.some((r) => r.state === 'streaming')) {
    storage.commit(initial, {
      ...initial,
      reviews: initial.reviews.map((r) => (r.state === 'streaming' ? { ...r, state: 'interrupted' } : r)),
    });
  }
  const recovery = storage.pendingDeletions();
  for (const { session } of recovery) deleting.set(session, dependencies(initial, session));

  function snapshot({ questions, reviews, marks, settings, research }: ReflectionState) {
    // A pending deletion loses its evidence role immediately, even during crash recovery.
    const visible = deleting.size
      ? reviews.map((review) => {
          const pending = [...deleting]
            .filter(([, lock]) => lock.reviews.has(review.id))
            .map(([session]) => session);
          return pending.length
            ? { ...review, invalid: [...new Set([...review.invalid, ...pending])] }
            : review;
        })
      : reviews;
    if (deleting.size) {
      const locked = new Set([...deleting.values()].flatMap((lock) => [...lock.questions]));
      research = research.map<ResearchProject>((project) =>
        locked.has(project.questionId) && project.status !== 'archived'
          ? { ...project, status: 'paused' }
          : project,
      );
    }
    return { questions, reviews: visible, marks, settings, ...(research.length && { research }) };
  }

  function requireResearchUnlocked(questionId: string) {
    for (const lock of deleting.values())
      if (lock.questions.has(questionId)) throw Error('该记录涉及正在删除的讨论。');
  }

  // The original discussion and the independent results live in different
  // stores. Never infer removal from a missing book, a network error or a lock.
  async function recoverDeletions(isRemoved: (session: string) => Promise<boolean>) {
    while (recovery.length) {
      const selection = recovery[0];
      const { session } = selection;
      const removed = await isRemoved(session);
      if (removed === true) {
        const before = storage.read();
        storage.commit(before, removeSource(before, session, selection), session);
      } else if (removed === false) storage.cancelDeletion(session);
      else throw Error('无法核实原讨论的删除状态。');
      deleting.delete(session);
      recovery.shift();
    }
  }

  function hints() {
    const data = storage.hints();
    return { ...data, removed: [...data.removed, ...deleting.keys()] };
  }

  function verifyDeletion(sessionValue: unknown, choice: unknown) {
    const session = validated(id, sessionValue),
      selection = validated(deletionSchema, choice);
    const fingerprint = JSON.stringify(selection);
    const lock = deleting.get(session);
    const before = storage.read();
    // The host can await removal of the original between preflight and commit.
    // Lock exactly that set, without blocking unrelated edits or losing them.
    if (lock) {
      if (lock.selection !== fingerprint) throw Error('清理选择已变化，请重新确认。');
      return { session, before, next: removeSource(before, session, selection) };
    }
    const t = previews.get(session);
    if (!t || !current(t, selection.token) || before.revision !== t.revision)
      throw Error('删除影响已变化，请重新预览。');
    const next = removeSource(before, session, selection);
    const { questions, reviews } = dependencies(before, session);
    if (before.reviews.some((r) => reviews.has(r.id) && r.state === 'streaming'))
      throw Error('请先停止本次回顾，再删除原讨论。');
    for (const other of deleting.values()) {
      if (
        [...questions].some((q) => other.questions.has(q)) ||
        [...reviews].some((r) => other.reviews.has(r))
      )
        throw Error('关联的记录正在清理，请稍后重试。');
    }
    storage.prepareDeletion(session, selection.questions, selection.reviews, before.revision);
    deleting.set(session, { selection: fingerprint, questions, reviews });
    previews.delete(session);
    return { session, before, next };
  }

  async function publish(verify: VerifySources, token: string) {
    if (publishing) throw Error('正在同步思想回顾，请稍候。');
    const t = pending;
    if (!t || deleting.size || !current(t, token)) throw Error('同步内容已变更，请重新预览。');
    pending = undefined;
    publishing = true;
    let count = 0,
      skipped = 0;
    try {
      for (const file of t.files) {
        if (!current(t, token)) throw Error('同步已停下，请重新预览。');
        const allowed = async () => {
          if (deleting.size || !current(t, token)) return false;
          if (file.kind === 'reviews' && (!verify || (await verify(structuredClone(file.sources))) !== true))
            return false;
          return !deleting.size && current(t, token);
        };
        if (!(await allowed())) {
          skipped++;
          continue;
        }
        if (!publisher) throw Error('尚未配置知识库同步。');
        const { path, content } = file;
        const expected = storage.receiptFor(path);
        const oid = await publisher.publishReflection({ path, content, expected, allowed });
        if (typeof oid !== 'string' || !/^[a-f0-9]{40}$/u.test(oid)) throw Error('未收到有效的同步回执。');
        if (closed) throw Error('同步已关闭，请重新核对。');
        storage.recordReceipt(path, oid);
        count++;
      }
      return {
        message:
          '已核对 ' + count + ' 条记录。' + (skipped ? '另有 ' + skipped + ' 条来源已失效，未发送。' : ''),
      };
    } finally {
      publishing = false;
    }
  }

  return {
    snapshot: () => snapshot(storage.read()),
    hints,
    recoverDeletions,
    isRemoved: (session: unknown) => hints().removed.includes(validated(id, session)),
    removedSessions: () => hints().removed,
    change(command: unknown) {
      const before = storage.read();
      const change = validated(changeSchema, command);
      for (const [session, lock] of deleting) {
        if (
          ('id' in change && lock.questions.has(change.id)) ||
          ('sessions' in change && change.sessions.includes(session)) ||
          (change.type === 'mark' && change.session === session) ||
          (change.type === 'create' && change.parents?.some((parent) => lock.questions.has(parent))) ||
          (change.type === 'relate' && lock.questions.has(change.other))
        )
          throw Error('该记录涉及正在删除的讨论。');
      }
      const next = changeRecords(before, change, nonce);
      storage.commit(before, next);
      return snapshot(next);
    },
    research(input: unknown) {
      const command = validated(researchCommandSchema, input);
      requireResearchUnlocked(command.questionId);
      const before = storage.read();
      const next = changeResearch(before, command, new Date().toISOString());
      storage.commit(before, next);
      return snapshot(next);
    },
    saveReview(input: unknown, append?: ResearchAppend) {
      const before = storage.read();
      const review = validated(reviewSchema, input);
      if (
        review.sources.some((s) => deleting.has(s.session)) ||
        [...deleting.values()].some(
          (lock) => lock.reviews.has(review.id) || (review.parentId && lock.reviews.has(review.parentId)),
        )
      )
        throw Error('该记录涉及正在删除的讨论。');
      const reviewed = saveReview(before, review);
      const update = append === undefined ? undefined : validated(researchAppendSchema, append);
      if (update) requireResearchUnlocked(update.questionId);
      const next = update ? appendResearch(reviewed, review, update) : reviewed;
      storage.commit(before, next);
      return snapshot(next);
    },
    impact(value: unknown) {
      const session = validated(id, value);
      if (deleting.has(session)) throw Error('该讨论正在删除。');
      for (const [key, t] of previews) if (t.expires <= Date.now()) previews.delete(key);
      const state = storage.read(),
        impact = affectedRecords(state, session);
      const deletion = ticket(state);
      previews.set(session, deletion);
      return { ...impact, token: deletion.token };
    },
    validateForget(value: unknown, choice: unknown) {
      verifyDeletion(value, choice);
      return true;
    },
    forget(value: unknown, choice: unknown) {
      const { session, before, next } = verifyDeletion(value, choice);
      // The host has removed the original. A rollback must retain the journal
      // even when the host's finally block releases a failed preflight.
      const lock = deleting.get(session);
      if (lock) delete lock.selection;
      storage.commit(before, next, session);
      deleting.delete(session);
      return snapshot(next);
    },
    cancelForget(value: unknown) {
      const session = validated(id, value);
      if (deleting.get(session)?.selection) {
        storage.cancelDeletion(session);
        deleting.delete(session);
      }
    },
    preview() {
      const state = storage.read();
      pending = { ...ticket(state), files: filesFor(state) };
      return { token: pending.token, files: pending.files.map(({ path, content }) => ({ path, content })) };
    },
    publish,
    close() {
      if (closed) return;
      closed = true;
      pending = undefined;
      previews.clear();
      deleting.clear();
      storage.close();
    },
  };
}
