import type { ReflectionState, Review } from './reflection-records.ts';
import type { ResearchAppend, ResearchCommand, ResearchEdition, ResearchProject } from './research.ts';

const changed = '研究档案已变化，请刷新后再试。';

function current(state: ReflectionState, questionId: string, revision: number) {
  const project = state.research.find((p) => p.questionId === questionId);
  if (!project || project.revision !== revision) throw Error(changed);
  return project;
}

function active(project: ResearchProject) {
  if (project.status === 'paused' || project.status === 'archived') throw Error('请先恢复这项研究。');
}

function replace(state: ReflectionState, updated: ResearchProject): ReflectionState {
  const research = state.research.map((project) =>
    project.questionId === updated.questionId ? { ...updated, revision: updated.revision + 1 } : project,
  );
  return { ...state, research };
}

export function changeResearch(
  state: ReflectionState,
  command: ResearchCommand,
  now: string,
): ReflectionState {
  const { questionId } = command;
  if (!state.questions.some((q) => q.id === questionId)) throw Error(changed);
  if (command.type === 'begin') {
    if (state.research.some((p) => p.questionId === questionId)) return state;
    const project: ResearchProject = {
      questionId,
      revision: 1,
      createdAt: now,
      status: 'waiting',
      editions: [],
      decisions: [],
    };
    return { ...state, research: [project, ...state.research] };
  }
  const project = current(state, questionId, command.revision);
  if (command.type === 'status') {
    return project.status === command.status ? state : replace(state, { ...project, status: command.status });
  }
  active(project);
  const { reviewId } = command;
  const review = state.reviews.find((r) => r.id === reviewId);
  if (
    !project.editions.some((e) => e.reviewId === reviewId) ||
    review?.state !== 'complete' ||
    review.invalid.length
  )
    throw Error('这一版研究的出处已失效。');
  if (project.decisions.some((d) => d.reviewId === reviewId && d.choice === 'close'))
    throw Error('已关闭这个研究方向。');
  if (command.type === 'answer') {
    const response = { text: command.text, createdAt: now };
    const editions = project.editions.map((e) =>
      e.reviewId === reviewId ? { ...e, responses: [...(e.responses ?? []), response] } : e,
    );
    return replace(state, { ...project, editions });
  }
  const { choice, reason } = command;
  const decision = { reviewId, choice, reason, createdAt: now };
  return replace(state, {
    ...project,
    decisions: [...project.decisions, decision],
    status: choice === 'accept' ? 'settled' : choice === 'reject' ? 'waiting' : project.status,
  });
}

export function appendResearch(
  state: ReflectionState,
  review: Omit<Review, 'invalid'>,
  input: ResearchAppend,
) {
  const { questionId, questionVersion, finding } = input;
  const project = current(state, questionId, input.revision);
  active(project);
  if (state.questions.find((q) => q.id === questionId)?.versions.length !== questionVersion)
    throw Error(changed);
  if (
    review.state !== 'complete' ||
    !finding.citations.every((number) => review.sources.some((s) => s.number === number))
  )
    throw Error('研究尚未完成或出处编号不符。');
  // saveReview has already rejected a second terminal state for this review ID.
  const edition: ResearchEdition = {
    ...finding,
    reviewId: review.id,
    createdAt: review.createdAt,
    questionVersion,
    author: 'discovery',
  };
  return replace(state, { ...project, editions: [...project.editions, edition] });
}

// Removing the original keeps the reader's independent work (review.invalid
// prevents reuse). Only explicit cleanup of a review removes its edition.
export function retainResearch(
  projects: ResearchProject[],
  retainedQuestions: Set<string>,
  retainedReviews: Set<string>,
  invalidatedReviews?: Set<string>,
) {
  return projects
    .filter((p) => retainedQuestions.has(p.questionId))
    .map<ResearchProject>((project) => {
      const editions = project.editions.filter((e) => retainedReviews.has(e.reviewId));
      if (
        editions.length === project.editions.length &&
        !editions.some((e) => invalidatedReviews?.has(e.reviewId))
      )
        return project;
      const decisions = project.decisions.filter((d) => retainedReviews.has(d.reviewId));
      // Losing a veto must never fall back to the older edition or to the
      // question title and silently start suggesting the closed direction.
      const latest = new Map(project.decisions.map((d) => [d.reviewId, d.choice]));
      const lostVeto = [...latest].some(
        ([id, choice]) => choice !== 'accept' && (!retainedReviews.has(id) || invalidatedReviews?.has(id)),
      );
      const status = lostVeto && project.status !== 'archived' ? 'paused' : project.status;
      return { ...project, revision: project.revision + 1, status, editions, decisions };
    });
}
