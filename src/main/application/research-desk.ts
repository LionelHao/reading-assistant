import { z } from 'zod';
import type { Question, Review, ReviewSource } from '../domain/reflection-records.ts';
import type { ResearchCandidate, ResearchProject } from '../domain/research.ts';
import { dailyResearch, rankResearch } from '../domain/research-signals.ts';

type Snapshot = { questions: Question[]; reviews: Review[]; research?: ResearchProject[] };
type Locator = { session: string; round: number };
const published = z.object({
  session: z.uuid(),
  document: z.string().regex(/^[a-f0-9]{12,64}$/u),
  round: z.int().positive(),
  date: z.iso.datetime({ offset: true }),
  token: z.uuid(),
  question: z.string().min(1).max(16000),
  files: z.array(z.object({ path: z.string().max(640) })),
});
type Row = z.infer<typeof published>;
interface Ports {
  snapshot(): Snapshot;
  partnerNames?(): readonly string[];
  enabled(): Promise<boolean>;
  published(): unknown[];
  visible(document: string, session: string): boolean;
  resolve(row: Row, path: string): Promise<{ date: string; oid: string } | undefined>;
  verify(sources: ReviewSource[]): Promise<boolean>;
}
type Hit = ResearchCandidate & { round: number };
type Observation = Locator & { date: string; text: string; row: Row; path: string };

function currentReviews(project: ResearchProject, reviews: Review[]) {
  const edition = project.editions.at(-1);
  const ids = new Set(project.decisions.filter((d) => d.choice !== 'accept').map((d) => d.reviewId));
  if (edition) ids.add(edition.reviewId);
  return reviews.filter((r) => ids.has(r.id));
}

export function researchDesk(ports: Ports) {
  async function readable(project: ResearchProject, reviews: Review[]) {
    for (const review of currentReviews(project, reviews)) {
      if (review.invalid.length || review.state !== 'complete' || !(await ports.verify(review.sources)))
        return false;
    }
    return true;
  }

  // Read only completed, approved turns. A delayed export cannot turn an old
  // event into a change of mind: the date is taken from the original turn.
  function observations(from?: string, to?: string) {
    const result: Observation[] = [];
    for (const raw of ports.published()) {
      const parsed = published.safeParse(raw);
      if (!parsed.success) continue;
      const row = parsed.data;
      const { session, document, round, question, files, date } = row;
      const day = date.slice(0, 10);
      if ((from && day < from) || (to && day > to) || !ports.visible(document, session)) continue;
      const version = document.slice(0, 12);
      const suffix = '-' + version + '/讨论/' + session + '/第' + String(round).padStart(4, '0') + '轮.md';
      const path = files.find(
        (f) => f.path.startsWith('20-Areas/阅读/书籍/') && f.path.endsWith(suffix),
      )?.path;
      if (!path) continue;
      result.push({ session, round, date, text: question, row, path });
    }
    return result;
  }

  // Defer disk reads and Git verification until a local match exists.
  async function verifyHit({ row, path, date, session, round }: Observation) {
    const live = await ports.resolve(row, path);
    if (!live || date !== live.date) return false;
    return ports.verify([
      {
        session,
        round,
        date: date.slice(0, 10),
        version: row.document.slice(0, 12),
        path,
        oid: live.oid,
        title: '',
        number: 1,
      },
    ]);
  }

  async function suggestions(state: Snapshot, id?: string, from?: string, to?: string) {
    const projects = state.research?.filter(
      (p) => (!id || p.questionId === id) && (p.status === 'waiting' || p.status === 'settled'),
    );
    if (!projects?.length || !(await ports.enabled())) return [];
    const rows = observations(from, to);
    const names = ports.partnerNames?.();
    const hits: Hit[] = [];
    const checks = new Map<string, Promise<boolean>>();
    for (const project of projects) {
      const question = state.questions.find((q) => q.id === project.questionId);
      if (!question) continue;
      const ranked = rankResearch(project, question, state.reviews, rows, names);
      if (!ranked.length || !(await readable(project, state.reviews))) continue;
      let displayed = 0;
      for (const candidate of ranked) {
        const found = rows.find(
          (r) => r.session === candidate.session && r.date === candidate.date && r.round === candidate.round,
        );
        if (!found) continue;
        const key = found.session + '/' + found.round;
        const check = checks.get(key) ?? verifyHit(found);
        checks.set(key, check);
        if (await check) {
          hits.push({ ...candidate, round: found.round });
          if (++displayed === 3) break;
        }
      }
    }
    return hits;
  }

  async function dashboard() {
    const state = ports.snapshot();
    if (!state.research?.length) return state;
    const candidates = await suggestions(state);
    // Don't let a slow lookup restore candidates that the reader just closed.
    const latest = ports.snapshot();
    const visible = candidates.filter(
      (c) =>
        latest.research?.some(
          (p) =>
            p.questionId === c.questionId &&
            state.research?.some((old) => old.questionId === p.questionId && old.revision === p.revision),
        ) && !latest.questions.find((q) => q.id === c.questionId)?.invalid.length,
    );
    return { ...latest, candidates: visible };
  }

  async function priority(id: string, from?: string, to?: string) {
    const state = ports.snapshot();
    const project = state.research?.find((p) => p.questionId === id);
    if (!project || !['waiting', 'settled'].includes(project.status)) return [];
    const hits = await suggestions(state, id, from, to);
    const refs: Locator[] = [];
    function add({ session, round }: Locator) {
      if (refs.length < 3 && !refs.some((x) => x.session === session)) refs.push({ session, round });
    }
    if (hits[0]) add(hits[0]);
    const previous = hits[0]?.revisit ?? project.editions.at(-1)?.reviewId;
    const choice = project.decisions.filter((d) => d.reviewId === previous).at(-1)?.choice;
    if (choice === 'close' || (choice === 'reject' && !hits[0]?.revisit)) return refs;
    const edition = project.editions.find((e) => e.reviewId === previous);
    const review = state.reviews.find((r) => r.id === previous);
    if (
      edition &&
      review &&
      edition.questionVersion === state.questions.find((q) => q.id === id)?.versions.length &&
      !review.invalid.length &&
      (await ports.verify(review.sources))
    ) {
      for (const source of review.sources)
        if (
          edition.citations.includes(source.number) &&
          (!from || source.date >= from) &&
          (!to || source.date <= to)
        )
          add(source);
    }
    for (const hit of hits) add(hit);
    return refs;
  }

  async function daily(session: string, text: string) {
    const state = ports.snapshot();
    const names = ports.partnerNames?.();
    const memory = { session, text, date: new Date().toISOString() };
    for (const project of state.research ?? []) {
      const question = state.questions.find((q) => q.id === project.questionId);
      if (!question) continue;
      const ids = dailyResearch(project, question, state.reviews, memory, names);
      if (ids.length && (await readable(project, state.reviews)))
        return { ids, key: project.questionId + '/' + project.revision };
    }
  }
  return { dashboard, priority, daily };
}
