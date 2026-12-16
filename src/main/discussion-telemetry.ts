import { appendFile, mkdir, open, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ROOT_CONTEXT, SpanStatusCode, trace, type Attributes, type Span } from '@opentelemetry/api';
import { AlwaysOnSampler, BasicTracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { createModelTraceStore } from './model-trace-store.ts';
import { withModelSpan } from './ai/observability/metrics.ts';
import { attributesOf, metricAttributes } from './ai/observability/attributes.ts';
import { startStep, withinStep, endStep, recordData } from './ai/observability/runtime.ts';
import type { AssistantMessage, ModelExchange, ObserveModelExchange } from './types.ts';

const maxFileBytes = 5 * 1024 * 1024;
const toMilliseconds = ([seconds, nanoseconds]: [number, number]) => seconds * 1000 + nanoseconds / 1e6;
const stages = new Set(['reading.model', 'reading.retrieval', 'reading.graph', 'reading.tool']);
const events = new Set([
  'reading.delivery',
  'reading.intent',
  'reading.route',
  'reading.chapter_coverage',
  'reading.retrieval_result',
  'reading.retrieval_rejected',
  'reading.supplement',
  'reading.supplement_result',
  'reading.citations',
]);

// The remote projection never consumes this local event. Keep its allowlist
// separate so the same keys cannot enter remote span metadata via another path.
function localDelivery(input: Attributes) {
  const counts: Record<string, number> = {};
  for (const key of [
    'generatedCount',
    'cancelledCount',
    'modelFailureCount',
    'blockedCount',
    'partialCount',
    'gapCount',
    'missingJudgmentCount',
    'missingVerificationCount',
    'staleCitationCount',
    'recoveryCount',
  ]) {
    const value = input[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) counts[key] = value;
  }
  const { answerGoal, evidencePlan } = input;
  return {
    ...counts,
    ...(typeof answerGoal === 'string' &&
      ['fact', 'explain', 'discussion', 'mixed'].includes(answerGoal) && { answerGoal }),
    ...(typeof evidencePlan === 'string' &&
      ['none', 'selection', 'local', 'web', 'local_web'].includes(evidencePlan) && { evidencePlan }),
  };
}

function spanRecord(span: ReadableSpan, hasContent: boolean) {
  return {
    spanId: span.spanContext().spanId,
    parentSpanId: span.parentSpanContext?.spanId,
    name: span.name,
    startedAtMs: toMilliseconds(span.startTime),
    durationMs: toMilliseconds(span.duration),
    status: SpanStatusCode[span.status.code],
    ...(hasContent && { hasContent: true }),
    attributes: metricAttributes(span.attributes),
    events: span.events.map((event) => ({
      name: event.name,
      atMs: toMilliseconds(event.time),
      attributes:
        event.name === 'reading.delivery'
          ? localDelivery(event.attributes ?? {})
          : metricAttributes(event.attributes ?? {}),
    })),
  };
}

/** 独立 provider 只记录本地 JSONL。远程步骤单独维护层级和内容，不将正文写入本机指标。 */
export function createDiscussionTelemetry(file: string) {
  const content = createModelTraceStore(dirname(file));
  const inProgress = new Map<string, ReadableSpan[]>();
  let writes = Promise.resolve();
  let warned = false;
  let warnedContent = false;
  function warnContent() {
    if (!warnedContent) console.warn('无法保存或清理本地完整模型内容。');
    warnedContent = true;
  }
  const provider = new BasicTracerProvider({
    sampler: new AlwaysOnSampler(),
    spanProcessors: [
      {
        onStart() {},
        onEnd(span) {
          inProgress.get(span.spanContext().traceId)?.push(span);
        },
        forceFlush: () => writes,
        shutdown: () => writes,
      },
    ],
  });
  const tracer = provider.getTracer('reading-assistant.discussion');

  async function readFile(path: string) {
    const handle = await open(path, 'r').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!handle) return '';
    try {
      const { size } = await handle.stat();
      if (size > maxFileBytes) throw new Error('本机追踪文件超过 5 MiB，无法读取。');
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  }

  return {
    isContentEnabled: content.isEnabled,
    setContentEnabled: content.setEnabled,
    readModelContent: content.read,
    read() {
      // 与写入和轮转共用队列，避免读到半行或漏掉轮转中的文件。
      const snapshot = writes.then(() => Promise.all([readFile(file + '.1'), readFile(file)]));
      writes = snapshot.then(
        () => {},
        () => {},
      );
      return snapshot;
    },
    start(retry: boolean) {
      const root = tracer.startSpan('reading.discussion.ask', { attributes: { retry } }, ROOT_CONTEXT);
      const { traceId } = root.spanContext();
      const parent = trace.setSpan(ROOT_CONTEXT, root);
      const remote = startStep('reading.discussion.ask', 'chain');
      const spans: ReadableSpan[] = [];
      const running = new Set<Span>();
      const exchanges: Record<string, ModelExchange> = {};
      inProgress.set(traceId, spans);
      return {
        event(name: string, attributes: Attributes) {
          if (events.has(name)) root.addEvent(name, attributes);
        },
        async stage<T>(
          name: string,
          attributes: Attributes,
          work: (span?: Span, observeExchange?: ObserveModelExchange) => Promise<T>,
        ) {
          const span = tracer.startSpan(stages.has(name) ? name : 'reading.unknown', { attributes }, parent);
          const kind =
            name === 'reading.model'
              ? 'llm'
              : name === 'reading.retrieval'
                ? 'retriever'
                : name === 'reading.tool'
                  ? 'tool'
                  : 'chain';
          const step = remote ? startStep(name, kind, remote) : undefined;
          let outcome: 'complete' | 'failed' | 'cancelled' = 'complete';
          running.add(span);
          try {
            const observeExchange =
              name === 'reading.model'
                ? await content.observe((exchange) => {
                    exchanges[span.spanContext().spanId] = exchange;
                  })
                : undefined;
            return await withinStep(step, () =>
              name === 'reading.model'
                ? withModelSpan(span, () => work(span, observeExchange))
                : work(span, observeExchange),
            );
          } catch (error) {
            outcome = error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failed';
            if (outcome === 'failed') {
              span.setStatus({ code: SpanStatusCode.ERROR });
            }
            throw error;
          } finally {
            if (running.delete(span)) {
              span.end();
              // The provider records completed spans synchronously. The array is scoped to this turn.
              const record = spans.at(-1);
              if (step && record) endStep(step, attributesOf(spanRecord(record, false)), outcome);
            }
          }
        },
        async end(outcome: string, turn?: { question: string; reply: string }) {
          if (turn)
            recordData(remote, () => ({
              inputs: { question: turn.question },
              outputs: { reply: turn.reply },
            }));
          root.setAttribute('outcome', outcome);
          if (outcome === 'failed') root.setStatus({ code: SpanStatusCode.ERROR });
          if (outcome === 'complete') root.setStatus({ code: SpanStatusCode.OK });
          // 并行检索的一侧出错时，另一侧可能还在结束请求。
          for (const span of running) {
            span.setAttribute('incomplete', true);
            span.end();
          }
          running.clear();
          root.end();
          inProgress.delete(traceId);
          const rootSpan = spans.pop();
          if (!rootSpan) return;
          const completed = [rootSpan, ...spans];
          endStep(
            remote,
            attributesOf(spanRecord(rootSpan, false)),
            outcome === 'cancelled' ? 'cancelled' : outcome === 'complete' ? 'complete' : 'failed',
          );
          writes = writes
            .then(async () => {
              await mkdir(dirname(file), { recursive: true, mode: 0o700 });
              const size = await stat(file)
                .then((info) => info.size)
                .catch((error) => {
                  if (error.code === 'ENOENT') return 0;
                  throw error;
                });
              let writtenContent = false;
              if (Object.keys(exchanges).length) {
                try {
                  await content.write(traceId, exchanges);
                  writtenContent = true;
                } catch {
                  warnContent();
                }
              }
              const records = completed.map((span) =>
                spanRecord(span, writtenContent && Object.hasOwn(exchanges, span.spanContext().spanId)),
              );
              const line = JSON.stringify({ version: 1, traceId, spans: records }) + '\n';
              let retired = '';
              try {
                if (size && size + Buffer.byteLength(line) > maxFileBytes) {
                  const previous = await readFile(file + '.1');
                  await rename(file, file + '.1');
                  retired = previous;
                }
                await appendFile(file, line, { mode: 0o600 });
              } catch (error) {
                if (writtenContent) await content.remove(traceId).catch(warnContent);
                throw error;
              } finally {
                if (retired) await content.removeExpired(retired).catch(warnContent);
              }
            })
            .catch(() => {
              if (!warned) console.warn('无法写入本地阅读讨论追踪。');
              warned = true;
            });
          await writes;
        },
      };
    },
  };
}

export const noDiscussionTrace = {
  event(_name: string, _attributes: Attributes) {},
  stage<T>(
    _name: string,
    _attributes: Attributes,
    work: (span?: Span, observeExchange?: ObserveModelExchange) => Promise<T>,
  ) {
    return work();
  },
  async end(_outcome: string, _turn?: { question: string; reply: string }) {},
};

/** 仅采集模型适配器确认的停止原因和有效计数。 */
export function recordModelResult(span: Span | undefined, result: AssistantMessage) {
  if (!span) return;
  span.setAttribute('stopReason', result.stopReason);
  if (result.stopReason === 'error') span.setStatus({ code: SpanStatusCode.ERROR });
  const { input, output, cacheRead } = result.usage || {};
  for (const [key, value] of Object.entries({
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
  })) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) span.setAttribute(key, value);
  }
}
