import { z } from 'zod';
import { recallChoice } from './companion-input.ts';
import type { ApprovedRecall, createRecallGate, DiscoveryOptions } from './discussion-recall.ts';
import { allocateSpeeches, rosterForTurn, stopSpeech } from '../domain/companion-turn.ts';
import type { Companion, CompanionPreferences, CompanionRun } from '../domain/companions.ts';
import type { Turn } from '../domain/reading.ts';
import type { DiscussionRun } from '../ai/graphs/ports.ts';
import { webSearchPermission } from '../domain/web-intent.ts';
import { explicitLocalScope } from '../ai/graphs/intent-policy.ts';
import { recallIntent } from '../domain/discussion-recall.ts';
import type { ResearchAppend, ResearchFinding, ResearchProject } from '../domain/research.ts';
import type { ResearchInput } from '../ai/graphs/longitudinal-research.ts';
import type { Question, Review as SavedReview } from '../domain/reflection-records.ts';
import { allowFinding } from '../domain/research-signals.ts';

const request = z
  .strictObject({
    topic: z.string().trim().max(800),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    ids: z
      .array(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/))
      .min(1)
      .max(6),
    mode: z.enum(['independent', 'exchange']),
    questionId: z.uuid().optional(),
    research: z
      .strictObject({ revision: z.int().positive(), questionVersion: z.int().positive() })
      .optional(),
    parentId: z.uuid().optional(),
    recall: recallChoice.optional(),
  })
  .refine(
    (input) =>
      (!input.research || (!!input.questionId && !input.parentId)) &&
      new Set(input.ids).size === input.ids.length &&
      (input.mode !== 'exchange' || input.ids.length === 2) &&
      !(input.from && input.to && input.from > input.to),
  );

type Ref = {
  session: string;
  title: string;
  round: number;
  date: string;
  number: number;
  version: string;
  path: string;
  sha: string;
  oid: string;
  locator: string;
};
type State = 'streaming' | 'complete' | 'failed' | 'cancelled';
interface Review {
  id: string;
  createdAt: string;
  prompt: string;
  reply: string;
  sources: Ref[];
  parentId?: string;
  state: State;
}
interface Ports {
  nonce(): string;
  gate: ReturnType<typeof createRecallGate>;
  settings(): Promise<CompanionPreferences>;
  roster(): Companion[];
  partnerNames(): readonly string[];
  lookup(): {
    questions: Question[];
    research?: ResearchProject[];
    reviews: SavedReview[];
  };
  discovery(): DiscoveryOptions;
  save(review: Review, append?: ResearchAppend): void;
  priority(questionId: string, from?: string, to?: string): Promise<{ session: string; round: number }[]>;
  investigate(input: ResearchInput): Promise<ResearchFinding | undefined>;
  validate(grant: ApprovedRecall, preferences: CompanionPreferences): Promise<void>;
  trace(): DiscussionRun['tracing'];
  execute(
    run: Pick<DiscussionRun, 'turn' | 'companions' | 'signal' | 'recall' | 'tracing' | 'publish'>,
  ): Promise<unknown>;
}

function references(grant: ApprovedRecall): Ref[] {
  return grant.material.map(({ source, record }, index) => {
    const origin = grant.origins.find((group) => group.rows.some((row) => row.path === source.path));
    const row = origin?.rows.find((r) => r.path === source.path);
    if (!origin || !row) throw new Error('旧讨论的版本已变化，请重新选择。');
    return {
      session: origin.session,
      version: origin.version,
      title: record.title,
      round: record.round,
      date: row.date,
      number: index + 1,
      path: row.path,
      sha: row.sha,
      oid: row.oid,
      locator: row.locator,
    };
  });
}

/** An independent review only refers to its predecessor by id. Its text is never implicit model history. */
export function createThoughtReview(ports: Ports) {
  const context = {
    id: ports.nonce(),
    document: '',
    anchor: { text: '', page: null },
    updatedAt: '',
    createdAt: '',
    turns: [],
  };
  let running: AbortController | undefined;
  function cancel() {
    running?.abort();
    ports.gate.dismiss(context.id);
    return true;
  }
  async function start(value: unknown, windowSignal: AbortSignal) {
    if (running) throw new Error('还有一次回顾正在进行。');
    const parsed = request.safeParse(value);
    if (!parsed.success) {
      cancel();
      throw new Error('请检查日期、主题、参与伙伴和所选场次。');
    }
    const { topic, from, to, ids, mode, questionId, parentId, recall: choice, research } = parsed.data;
    running = new AbortController();
    const signal = AbortSignal.any([running.signal, windowSignal]);
    try {
      if (choice && !choice.approved) {
        ports.gate.dismiss(context.id, choice.token);
        return { note: '已取消本次回顾。' };
      }
      if (choice && !choice.selected?.length) throw new Error('请先选择允许回看的讨论。');
      const scope = explicitLocalScope(topic);
      if (!recallIntent(topic, scope, true) || webSearchPermission(topic).requested)
        throw new Error('本次限定了资料范围或要求联网。思想回顾仅使用你选择的旧讨论，请调整主题。');
      const roster = ports.roster();
      const preferences = await ports.settings();
      const { questions, reviews } = ports.lookup();
      const question = questions.find((q) => q.id === questionId);
      const parent = reviews.find((r) => r.id === parentId);
      if (
        (questionId && !question) ||
        (parentId && (!parent || parent.invalid.length || parent.state !== 'complete'))
      )
        throw new Error('所选问题或回顾已不可用。');
      const checkProject = () => {
        if (!research) return;
        const current = ports.lookup();
        const project = current.research?.find((p) => p.questionId === questionId);
        const q = current.questions.find((q) => q.id === questionId);
        if (
          !project ||
          project.revision !== research.revision ||
          !['waiting', 'settled'].includes(project.status) ||
          !q ||
          q.versions.length !== research.questionVersion ||
          q.invalid.length ||
          JSON.stringify(q.sessions) !== JSON.stringify(question?.sessions)
        )
          throw Error('研究或来源已变化，请重新选择。');
      };
      checkProject();
      const priority = research && questionId ? await ports.priority(questionId, from, to) : [];
      signal.throwIfAborted();
      checkProject();
      const preferred = [
        ...new Set([
          ...(question?.sessions.filter((id) => !question.invalid.includes(id)) ?? []),
          ...(parent?.sources.map((s) => s.session).filter((id) => !parent.invalid.includes(id)) ?? []),
        ]),
      ];
      const companions: CompanionRun = {
        profiles: [],
        preferences,
        roster: rosterForTurn(roster, ids, false),
        mode,
        suggest: false,
        reflection: true,
      };
      const speeches = allocateSpeeches(companions, ids, ports.nonce);
      const result = await ports.gate.prepare({
        current: context,
        question: topic,
        scope,
        companions,
        choice,
        signal,
        contextKey: JSON.stringify([questionId, parentId, question?.title, research]),
        discovery: {
          ...ports.discovery(),
          reflection: true,
          from,
          to,
          preferred,
          ...(priority.length && { priority }),
        },
      });
      signal.throwIfAborted();
      if (result.recallOffer) {
        if (research) result.recallOffer.partners.push('思想发现 Agent');
        return { recallOffer: result.recallOffer };
      }
      const grant = result.approved;
      if (!grant) return { note: result.unavailable || result.note || '未找到可用的过往讨论。' };
      const validate = async () => {
        await ports.validate(grant, preferences);
        checkProject();
        signal.throwIfAborted();
      };
      await validate();
      signal.throwIfAborted();
      const turn: Turn = {
        question: topic || '开放式思想回顾',
        speeches,
        reply: '',
        state: 'streaming',
        action: 'recall',
        sources: [],
      };
      const sources = references(grant);
      const id = ports.nonce(),
        createdAt = new Date().toISOString();
      let state: State = 'streaming';
      const record = (): Review => ({
        id,
        createdAt,
        prompt: turn.question,
        reply: turn.reply,
        state,
        sources,
        ...(parentId && { parentId }),
      });
      const publish = async () => ports.save(record());
      await publish();
      const tracing = ports.trace();
      let append: ResearchAppend | undefined;
      try {
        if (research && questionId) {
          const finding = await ports.investigate({
            topic,
            signal,
            validate,
            records: grant.material.map(({ record }, i) => ({
              number: sources[i].number,
              group: grant.origins.findIndex((g) => g.session === sources[i].session) + 1,
              date: record.date,
              question: record.question,
            })),
          });
          const current = ports.lookup();
          const project = current.research?.find((p) => p.questionId === questionId);
          if (
            finding &&
            question &&
            project &&
            allowFinding(
              project,
              question,
              current.reviews,
              finding,
              sources.map(({ number, session, date }, i) => ({
                number,
                session,
                date,
                text: grant.material[i].record.question,
              })),
              ports.partnerNames(),
            )
          )
            append = { questionId, ...research, finding };
          await validate();
        }
        await ports.execute({
          turn,
          companions,
          signal,
          tracing,
          publish,
          recall: { explicit: true, material: grant.material, validate },
        });
        if (research) await validate();
        signal.throwIfAborted();
        // A failed generation cannot authorize appending a research revision.
        state = speeches.some((s) => s.state === 'failed') ? 'failed' : 'complete';
      } catch (error) {
        state = signal.aborted ? 'cancelled' : 'failed';
        stopSpeech(turn, state);
        if (!signal.aborted) throw error;
      } finally {
        try {
          if (append && state === 'complete') {
            try {
              ports.save(record(), append);
            } catch (error) {
              state = 'failed';
              await publish();
              throw error;
            }
          } else await publish();
        } finally {
          await tracing.end(state, { question: turn.question, reply: turn.reply });
        }
      }
      return {
        review: { ...record(), invalid: [] },
        ...(research && {
          researchNote:
            state !== 'complete'
              ? '本次回顾未完成，研究档案未增加版本。'
              : append
                ? '本机研究档案已增加一版，猜想待你判断。'
                : '本次没有足够依据推进研究。已保留回顾，档案未增加版本。',
        }),
      };
    } catch (error) {
      ports.gate.dismiss(context.id);
      if (signal.aborted) return { note: '已停止本次回顾。' };
      throw error;
    } finally {
      running = undefined;
    }
  }
  return { start, cancel };
}
