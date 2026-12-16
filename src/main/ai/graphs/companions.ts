import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { speechTranscript, type CompanionSpeech } from '../../domain/companions.ts';
import type { Evidence } from '../../domain/reading.ts';
import type { AssistantMessage } from '../../types.ts';
import { ModelResponseError, type AnswerRequest } from '../chains/answer.ts';
import { answerWithCitations } from '../chains/cited-answer.ts';
import { prepareSpeech } from '../chains/companion.ts';
import { evidencePlan } from './answer-policy.ts';
import type { DiscussionRun } from './ports.ts';

/** Clarifications and verbatim source extracts are shared once, never regenerated per participant. */
export function fixedReply(run: Pick<DiscussionRun, 'turn'>, text: string) {
  const { turn } = run;
  const first = turn.speeches?.[0];
  if (first && turn.speeches) {
    first.text = text;
    first.state = 'complete';
    turn.reply = speechTranscript(turn.speeches);
  } else turn.reply = text;
}

interface SharedAnswer {
  request: AnswerRequest;
  evidence: Evidence[];
  web?: boolean;
  missingNotice?: string;
}

export function approvedSpeakers(run: DiscussionRun) {
  const { companions, turn } = run;
  const speeches = turn.speeches;
  if (!companions || !speeches?.length) throw new Error('缺少本轮阅读伙伴。');
  const { profiles, mode, firstRound } = companions;
  const exchange = mode === 'exchange';
  const retryResponse = Boolean(firstRound?.length);
  const count = exchange && !retryResponse ? 4 : profiles.length;
  if (
    new Set(profiles.map((profile) => profile.id)).size !== profiles.length ||
    speeches.length !== count ||
    (exchange && !retryResponse && profiles.length !== 2) ||
    (retryResponse && (speeches.length !== 1 || speeches[0].phase !== 'response'))
  )
    throw new Error('阅读伙伴与本轮获准的发言次数不一致。');
  return speeches.map((speech, index) => {
    const profile = profiles.find((entry) => entry.id === speech.partnerId);
    const phase = retryResponse || (exchange && index >= 2) ? 'response' : 'first';
    if (
      !profile ||
      speech.state !== 'pending' ||
      speech.phase !== phase ||
      speeches.slice(0, index).some((s) => s.phase === phase && s.partnerId === speech.partnerId)
    )
      throw new Error('阅读伙伴或发言阶段无效。');
    return { profile, speech };
  });
}

export function responseContext(run: DiscussionRun, speech: CompanionSpeech) {
  if (speech.phase === 'first') return [];
  const first = (run.companions?.firstRound ?? run.turn.speeches ?? []).filter((s) => s.phase === 'first');
  const other = first.find((s) => s.partnerId !== speech.partnerId);
  if (
    first.length !== 2 ||
    !other ||
    !first.some((s) => s.partnerId === speech.partnerId) ||
    first.some((s) => s.state !== 'complete' || !s.text.trim())
  )
    throw new Error('双方独答完成后才能互相回应。');
  speech.replyTo = other.id;
  return first;
}

interface SpeechRun extends SharedAnswer {
  run: DiscussionRun;
  speakers: ReturnType<typeof approvedSpeakers>;
}

async function speak(shared: SpeechRun, index: number) {
  const { run, request, evidence, web, missingNotice } = shared;
  const { turn, signal } = run;
  const { profile, speech } = shared.speakers[index];
  signal.throwIfAborted();
  const firstRound = responseContext(run, speech);
  speech.state = 'streaming';
  turn.reply = speechTranscript(turn.speeches ?? []);
  await run.publish();
  signal.throwIfAborted();
  if (run.recall) await run.recall.validate();
  signal.throwIfAborted();
  const { answer, output } = await prepareSpeech(
    run,
    request,
    profile,
    speech,
    firstRound,
    Boolean(web),
    Boolean(missingNotice) || !evidence.length,
    evidence,
  );
  // Each call gets a fresh reply buffer, while source numbering, usage and
  // cancellation remain shared for the whole reader-initiated turn.
  turn.modelRuns ??= [];
  const local = { ...turn, reply: '' };
  const publish = () => {
    speech.text = local.reply;
    turn.reply = speechTranscript(turn.speeches ?? []);
    turn.searchNote = local.searchNote;
    return run.publish();
  };
  const policy = { answerGoal: output.goal, evidencePlan: evidencePlan(run) };
  let response;
  try {
    response = await answerWithCitations(
      { ...run, turn: local, publish },
      answer,
      evidence,
      web ? 'web_answer' : 'answer',
      missingNotice,
      output,
    );
    signal.throwIfAborted();
  } catch (error) {
    if (signal.aborted) run.tracing.event('reading.delivery', { ...policy, cancelledCount: 1 });
    else if (error instanceof ModelResponseError) {
      run.tracing.event('reading.delivery', { ...policy, modelFailureCount: 1 });
      // Continue only explicitly allocated independent slots. Never replay the
      // failed request, and never construct a response from an incomplete pair.
      if (shared.speakers.length > 1 && speech.phase === 'first') {
        speech.state = 'failed';
        turn.error = '部分伙伴的模型请求未能完成。';
        await publish();
        return { response: undefined, skipResponses: run.companions?.mode === 'exchange' };
      }
    }
    throw error;
  }
  const outcome = output.outcome();
  if (!outcome) throw new Error('未收到发言校验结果。');
  run.delivery?.push(outcome);
  run.tracing.event('reading.delivery', {
    ...policy,
    generatedCount: Number(outcome.generated),
    blockedCount: Number(outcome.status === 'blocked' || outcome.status === 'empty'),
    partialCount: Number(outcome.status === 'partial'),
    gapCount: Number(outcome.status === 'gap'),
    missingJudgmentCount: Number(outcome.status === 'missing_judgment'),
    missingVerificationCount: Number(outcome.status === 'missing_verification'),
    staleCitationCount: outcome.stale,
    recoveryCount: outcome.recovered,
  });
  const failed =
    outcome.status === 'blocked' ||
    outcome.status === 'empty' ||
    outcome.status === 'missing_judgment' ||
    outcome.status === 'missing_verification';
  speech.state = failed ? 'failed' : 'complete';
  await publish();
  if (failed)
    return { response, skipResponses: speech.phase === 'first' && run.companions?.mode === 'exchange' };
  const proposal = response?.stopReason === 'stop' ? output.proposal() : undefined;
  if (proposal) turn.suggestion = proposal;
  // A citation-gap notice or truncated reply is not a position to debate.
  const skipResponses =
    speech.phase === 'first' &&
    run.companions?.mode === 'exchange' &&
    (outcome.status !== 'delivered' || !output.hasAnswer() || response?.stopReason !== 'stop');
  return { response, skipResponses };
}

const state = Annotation.Root({
  index: Annotation<number>(),
  count: Annotation<number>(),
  response: Annotation<AssistantMessage | undefined>(),
});
const context = z.object({ shared: z.custom<SpeechRun>() });

// The host has already allocated all slots. No generated text can schedule a
// speaker, expand the budget or trigger retrieval. The common request never changes.
const speakers = new StateGraph(state, { context })
  .addNode('speak', async (s, config) => {
    const shared = config.context?.shared;
    if (!shared) throw new Error('缺少本轮阅读伙伴上下文。');
    const { response, skipResponses } = await speak(shared, s.index);
    return {
      index: s.index + 1,
      count: skipResponses
        ? shared.speakers.filter(({ speech }) => speech.phase === 'first').length
        : s.count,
      response: s.response?.stopReason === 'length' ? s.response : response,
    };
  })
  .addEdge(START, 'speak')
  .addConditionalEdges('speak', (s) => (s.index < s.count ? 'speak' : END), ['speak', END])
  .compile({ name: 'reading.companions' });

export async function answerWithCompanions(run: DiscussionRun, answer: SharedAnswer) {
  const slots = approvedSpeakers(run);
  const shared = { run, speakers: slots, ...answer };
  const result = await speakers.invoke(
    { index: 0, count: slots.length },
    { context: { shared }, recursionLimit: slots.length + 2 },
  );
  return result.response;
}
