import { retainResearch } from './research-records.ts';
import type { ResearchProject } from './research.ts';

export interface ReviewSource {
  session: string;
  title: string;
  round: number;
  number: number;
  date: string;
  path?: string;
  sha?: string;
  oid?: string;
  locator?: string;
  version?: string;
}
export interface Review {
  id: string;
  createdAt: string;
  prompt: string;
  reply: string;
  state: 'streaming' | 'complete' | 'cancelled' | 'failed' | 'interrupted';
  sources: ReviewSource[];
  parentId?: string;
  invalid: string[];
}
export interface Question {
  id: string;
  title: string;
  versions: string[];
  parents: string[];
  parentVersions: number[];
  related: string[];
  sessions: string[];
  invalid: string[];
}
export interface Settings {
  questions: boolean;
  reviews: boolean;
}
export interface ReflectionState {
  questions: Question[];
  reviews: Review[];
  research: ResearchProject[];
  marks: string[];
  removed: string[];
  settings: Settings;
  revision: number;
}
export type ReflectionChange =
  | { type: 'create'; title: string; sessions: string[]; parents?: string[] }
  | { type: 'rename'; id: string; title: string }
  | { type: 'relate'; id: string; other: string; linked: boolean }
  | { type: 'sources'; id: string; sessions: string[] }
  | { type: 'mark'; session: string; marked: boolean }
  | ({ type: 'settings' } & Settings);

function requireActive(state: ReflectionState, sessions: string[]) {
  if (sessions.some((session) => state.removed.includes(session))) throw Error('原讨论已删除。');
}
function toggle(ids: string[], id: string, enabled: boolean) {
  if (ids.includes(id) === enabled) return ids;
  return enabled ? [...ids, id] : ids.filter((value) => value !== id);
}

export function changeRecords(state: ReflectionState, change: ReflectionChange, makeId: () => string) {
  const { questions } = state;
  const question = (id: string) => {
    const value = questions.find((item) => item.id === id);
    if (!value) throw Error('长期问题已变更，请刷新后再试。');
    return value;
  };
  switch (change.type) {
    case 'settings':
      return { ...state, settings: { questions: change.questions, reviews: change.reviews } };
    case 'mark':
      requireActive(state, [change.session]);
      return { ...state, marks: toggle(state.marks, change.session, change.marked) };
    case 'create': {
      const { title, sessions, parents = [] } = change;
      requireActive(state, sessions);
      // Preserve the precise branch points, not a copy of another question's
      // discussion links or permissions. Later rewrites leave these intact.
      const parentVersions = parents.map((id) => question(id).versions.length);
      const created: Question = {
        id: makeId(),
        title,
        versions: [title],
        parents,
        parentVersions,
        related: [],
        sessions,
        invalid: [],
      };
      return { ...state, questions: [created, ...questions] };
    }
    case 'rename': {
      const target = question(change.id);
      const title = change.title;
      if (target.title === title) return state;
      return {
        ...state,
        questions: questions.map((q) =>
          q === target ? { ...q, title, versions: [...q.versions, title] } : q,
        ),
      };
    }
    case 'sources': {
      const target = question(change.id);
      requireActive(state, change.sessions);
      return {
        ...state,
        questions: questions.map((q) => (q === target ? { ...q, sessions: change.sessions } : q)),
      };
    }
    case 'relate': {
      const a = question(change.id),
        b = question(change.other);
      if (a === b) throw Error('请选择两个不同的问题。');
      return {
        ...state,
        questions: questions.map((q) =>
          q === a || q === b ? { ...q, related: toggle(q.related, q === a ? b.id : a.id, change.linked) } : q,
        ),
      };
    }
  }
}

export function saveReview(state: ReflectionState, review: Omit<Review, 'invalid'>) {
  const old = state.reviews.find((r) => r.id === review.id);
  const parent = state.reviews.find((r) => r.id === review.parentId);
  if (
    review.parentId &&
    (!parent || parent.id === review.id || parent.state !== 'complete' || parent.invalid.length)
  )
    throw Error('原回顾已失效，不能接续。');
  if (
    old &&
    (old.state !== 'streaming' ||
      old.createdAt !== review.createdAt ||
      old.prompt !== review.prompt ||
      old.parentId !== review.parentId ||
      JSON.stringify(old.sources) !== JSON.stringify(review.sources) ||
      !review.reply.startsWith(old.reply))
  )
    throw Error('回顾已保存或内容不一致。');
  const invalid = review.sources.map((s) => s.session).filter((id) => state.removed.includes(id));
  if (invalid.length && (!old || review.state === 'complete')) throw Error('原讨论已删除。');
  const saved = { ...review, invalid: [...new Set([...(old?.invalid ?? []), ...invalid])] };
  return {
    ...state,
    reviews: old ? state.reviews.map((r) => (r === old ? saved : r)) : [saved, ...state.reviews],
  };
}

export function affectedRecords(state: ReflectionState, session: string) {
  if (state.removed.includes(session)) throw Error('讨论已经清理。');
  const questions = state.questions.filter((q) => q.sessions.includes(session));
  const reviews = new Set<string>();
  // Child reviews can refer to an earlier answer without repeating all its citations.
  // Records are stored newest first, so parents precede children in reverse order.
  for (const review of [...state.reviews].reverse()) {
    if (
      review.sources.some((s) => s.session === session) ||
      (review.parentId && reviews.has(review.parentId))
    )
      reviews.add(review.id);
  }
  const linked = new Map<string, string>();
  const titles = new Map(state.questions.map((q) => [q.id, q.title]));
  const research = state.research ?? [];
  for (const project of research) {
    const title = titles.get(project.questionId);
    if (title) for (const edition of project.editions) linked.set(edition.reviewId, title);
  }
  return {
    questions: questions.map(({ id, title, parents, related }) => ({
      id,
      title,
      parents,
      related,
      ...(research.some((p) => p.questionId === id) && { research: true }),
    })),
    reviews: state.reviews
      .filter((r) => reviews.has(r.id))
      .map(({ id, prompt }) => ({
        id,
        prompt,
        ...(linked.has(id) && { researchTitle: linked.get(id) }),
      })),
    marked: state.marks.includes(session),
  };
}

export function removeSource(
  state: ReflectionState,
  session: string,
  cleanup: { questions: string[]; reviews: string[] },
) {
  const impact = affectedRecords(state, session);
  const affectedQuestions = new Set(impact.questions.map((q) => q.id));
  const affectedReviews = new Set(impact.reviews.map((r) => r.id));
  const questions = new Set(cleanup.questions),
    reviews = new Set(cleanup.reviews);
  if (
    cleanup.questions.some((id) => !affectedQuestions.has(id)) ||
    cleanup.reviews.some((id) => !affectedReviews.has(id))
  )
    throw Error('清理选择超出预览范围。');
  return {
    ...state,
    removed: [...state.removed, session],
    marks: toggle(state.marks, session, false),
    research: retainResearch(
      state.research ?? [],
      new Set(state.questions.filter((q) => !questions.has(q.id)).map((q) => q.id)),
      new Set(state.reviews.filter((r) => !reviews.has(r.id)).map((r) => r.id)),
      affectedReviews,
    ),
    questions: state.questions
      .filter((q) => !questions.has(q.id))
      .map((q) => {
        const invalid = affectedQuestions.has(q.id) ? toggle(q.invalid, session, true) : q.invalid;
        const related = q.related.filter((id) => !questions.has(id));
        return invalid === q.invalid && related.length === q.related.length ? q : { ...q, invalid, related };
      }),
    reviews: state.reviews
      .filter((r) => !reviews.has(r.id))
      .map((r) => (affectedReviews.has(r.id) ? { ...r, invalid: toggle(r.invalid, session, true) } : r)),
  };
}
