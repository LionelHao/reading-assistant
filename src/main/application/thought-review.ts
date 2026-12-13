import { z } from 'zod';
import { recallChoice } from './companion-input.ts';
import type { ApprovedRecall, createRecallGate, DiscoveryOptions } from './discussion-recall.ts';
import { allocateSpeeches, stopSpeech } from '../domain/companion-turn.ts';
import type { Companion, CompanionPreferences, CompanionRun } from '../domain/companions.ts';
import type { Turn } from '../domain/reading.ts';
import type { DiscussionRun } from '../ai/graphs/ports.ts';
import { webSearchPermission } from '../domain/web-intent.ts';
import { explicitLocalScope } from '../ai/graphs/intent-policy.ts';
import { recallIntent } from '../domain/discussion-recall.ts';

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
    parentId: z.uuid().optional(),
    recall: recallChoice.optional(),
  })
  .refine(
    (input) =>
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
  roster: Companion[];
  lookup(): {
    questions: { id: string; title: string; sessions: string[]; invalid: string[] }[];
    reviews: { id: string; state: string; sources: { session: string }[]; invalid: string[] }[];
  };
  discovery(): DiscoveryOptions;
  save(review: Review): void;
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
    const { topic, from, to, ids, mode, questionId, parentId, recall: choice } = parsed.data;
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
      const preferences = await ports.settings();
      const { questions, reviews } = ports.lookup();
      const question = questions.find((q) => q.id === questionId);
      const parent = reviews.find((r) => r.id === parentId);
      if (
        (questionId && !question) ||
        (parentId && (!parent || parent.invalid.length || parent.state !== 'complete'))
      )
        throw new Error('所选问题或回顾已不可用。');
      const preferred = [
        ...new Set([
          ...(question?.sessions.filter((id) => !question.invalid.includes(id)) ?? []),
          ...(parent?.sources.map((s) => s.session).filter((id) => !parent.invalid.includes(id)) ?? []),
        ]),
      ];
      const companions: CompanionRun = {
        profiles: [],
        preferences,
        roster: ports.roster,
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
        contextKey: JSON.stringify([questionId, parentId, question?.title]),
        discovery: { ...ports.discovery(), reflection: true, from, to, preferred },
      });
      signal.throwIfAborted();
      if (result.recallOffer) return { recallOffer: result.recallOffer };
      const grant = result.approved;
      if (!grant) return { note: result.unavailable || result.note || '未找到可用的过往讨论。' };
      const validate = () => ports.validate(grant, preferences);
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
      try {
        await ports.execute({
          turn,
          companions,
          signal,
          tracing,
          publish,
          recall: { explicit: true, material: grant.material, validate },
        });
        signal.throwIfAborted();
        state = 'complete';
      } catch (error) {
        state = signal.aborted ? 'cancelled' : 'failed';
        stopSpeech(turn, state);
        if (!signal.aborted) throw error;
      } finally {
        try {
          await publish();
        } finally {
          await tracing.end(state, { question: turn.question, reply: turn.reply });
        }
      }
      return { review: { ...record(), invalid: [] } };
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
