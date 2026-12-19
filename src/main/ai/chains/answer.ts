import { streamModel, type ModelRequest } from '../../llm.ts';
import { recordModelResult } from '../../discussion-telemetry.ts';
import type { Message } from '../../types.ts';
import { prompt } from '../prompts/index.ts';
import type { DiscussionRun } from '../graphs/ports.ts';

// Only a failed provider response is isolated per speaker. A denied request,
// cancelled turn or storage failure must still stop the entire graph.
export class ModelResponseError extends Error {}

export interface AnswerRequest {
  promptId: string;
  messages: Message[];
  tools?: ModelRequest['tools'];
  choice?: ModelRequest['toolChoice'];
  localMetricsOnly?: boolean;
  maxOutputTokens?: number;
  mode?: 'stream' | 'buffer' | 'ignore';
}
export function withEvidence(promptId: string, history: Message[], data: unknown): AnswerRequest {
  return {
    promptId,
    messages: [
      { role: 'system', content: prompt(promptId) },
      ...history,
      { role: 'user', content: JSON.stringify(data) },
    ],
  };
}

export async function complete(
  run: DiscussionRun,
  phase: string,
  request: AnswerRequest,
  onBufferedText?: (delta: string) => Promise<void>,
) {
  const { turn, signal, tracing, publish } = run;
  const { messages, tools = [], choice = 'none', mode = 'stream', promptId } = request;
  signal.throwIfAborted();
  // An isolated evaluation may pause here for an exact-input grant. Keep
  // approval time outside the provider timeout and generation metrics.
  if (run.authorizeModelInput) {
    await run.authorizeModelInput(phase, messages);
    signal.throwIfAborted();
  }
  return tracing.stage('reading.model', { phase, promptId }, async (span, observeExchange) => {
    const started = performance.now();
    const events = streamModel({
      messages,
      tools,
      toolChoice: choice,
      signal,
      // The local store supplies this observer only while capture is enabled.
      // Suppressing remote model exchanges must not disable that separate choice.
      observeExchange,
      localMetricsOnly: request.localMetricsOnly,
      maxOutputTokens: request.maxOutputTokens,
      phase,
      promptId,
    });
    let first = true;
    let toolFirst = false;
    for await (const event of events) {
      if (event.type === 'toolcall_start' && first) toolFirst = true;
      if (
        event.type !== 'text_delta' ||
        mode === 'ignore' ||
        (toolFirst && mode === 'buffer' && tools.length)
      )
        continue;
      if (first) span?.setAttribute('firstTextMs', Math.round(performance.now() - started));
      if (mode === 'buffer' && onBufferedText) await onBufferedText(event.delta);
      if (mode === 'stream' && !signal.aborted) {
        turn.reply += first && turn.reply ? '\n\n' + event.delta : event.delta;
        await publish();
      }
      first = false;
    }
    const result = await events.result();
    recordModelResult(span, result);
    turn.modelRuns ??= [];
    turn.modelRuns.push({
      elapsedMs: Math.round(performance.now() - started),
      stop: result.stopReason,
      ...(result.usage && { usage: result.usage }),
    });
    signal.throwIfAborted();
    if (result.errorMessage) throw new ModelResponseError(result.errorMessage);
    if (result.stopReason === 'toolUse' && (choice === 'none' || !tools.length))
      throw new Error('模型未完成基于资料的回复。');
    return result;
  });
}
