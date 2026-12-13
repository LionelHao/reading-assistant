import './bootstrap.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Span } from '@opentelemetry/api';
import type { AssistantMessage, ModelExchange, ObserveModelExchange } from '../../types.ts';
import { modelConfiguration } from '../../model-settings.ts';
import { attributesOf, metricAttributes, registerModelHash, type MetricSpan } from './attributes.ts';
import { captureRequest, captureCompletion } from './exchange.ts';
import { currentStep, endStep, startStep } from './runtime.ts';
import { pendingTraces } from './transport.ts';
export { metricAttributes } from './attributes.ts';

let localDirectory: string | undefined;
let localWrites = Promise.resolve();
let warnedLocal = false;

/** Standalone model calls must not appear as additional discussions in the local dashboard. */
export function configureModelMetrics(directory?: string) {
  localDirectory = directory;
}

function writeStandalone(span: MetricSpan) {
  const directory = localDirectory;
  if (!directory) return;
  const line = JSON.stringify({ version: 1, startedAtMs: span.startedAtMs, ...attributesOf(span) }) + '\n';
  localWrites = localWrites
    .then(async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = join(directory, 'model-metrics.jsonl');
      const size = await stat(file)
        .then((info) => info.size)
        .catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return 0;
        });
      if (size + Buffer.byteLength(line) > 5 * 1024 * 1024) await rename(file, file + '.1');
      await appendFile(file, line, { mode: 0o600 });
    })
    .catch(() => {
      if (!warnedLocal) console.warn('无法保存本地模型指标。');
      warnedLocal = true;
    });
}

/** Let in-flight metric batches finish without indefinitely delaying application exit. */
export async function flushMetrics() {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.allSettled([localWrites, ...pendingTraces()]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const modelContext = new AsyncLocalStorage<Span>();

export function withModelSpan<T>(span: Span, work: () => Promise<T>) {
  return modelContext.run(span, work);
}

interface ModelMetadata {
  phase?: string;
  promptId?: string;
  promptVersion?: string | number;
  promptHash?: string;
}

/** Model requests already inside a discussion reuse that span and its single export. */
export function startModelMetrics(info: ModelMetadata = {}, localOnly = false) {
  const span = localOnly ? undefined : modelContext.getStore();
  const operation = localOnly ? undefined : span ? currentStep() : startStep('reading.model', 'llm');
  const full = operation?.trace.settings.mode === 'full';
  const config = modelConfiguration();
  if (full) {
    if (config.apiKey) operation.trace.secrets.add(config.apiKey);
    // Never guess a provider from a user-configured model name or export the endpoint.
    if (URL.parse(config.baseUrl)?.hostname === 'api.deepseek.com') operation.provider = 'deepseek';
  }
  let response: ModelExchange['response'] | undefined;
  const attributes = metricAttributes({ ...info });
  attributes.modelHash = createHash('sha256').update(config.model).digest('hex');
  registerModelHash(attributes.modelHash);
  const startedAtMs = Date.now();
  let ended = false;
  span?.setAttributes(attributes);
  return {
    onRequest: full ? (body: string) => captureRequest(operation, body) : undefined,
    observe(local?: ObserveModelExchange): ObserveModelExchange | undefined {
      if (!full) return local;
      return (exchange) => {
        response = exchange.response;
        local?.(exchange);
      };
    },
    firstText() {
      if (ended || attributes.firstTextMs !== undefined) return;
      attributes.firstTextMs = Math.max(0, Date.now() - startedAtMs);
      span?.setAttribute('firstTextMs', attributes.firstTextMs);
    },
    end(result: AssistantMessage) {
      if (ended) return;
      ended = true;
      captureCompletion(operation, result, response);
      if (span) return;
      const { input, output, cacheRead } = result.usage ?? {};
      const standalone = {
        name: 'reading.model',
        startedAtMs,
        durationMs: Date.now() - startedAtMs,
        status: result.stopReason === 'error' ? 'ERROR' : 'OK',
        attributes: {
          ...attributes,
          stopReason: result.stopReason,
          inputTokens: input,
          outputTokens: output,
          cacheReadTokens: cacheRead,
        },
      };
      writeStandalone(standalone);
      endStep(operation, attributesOf(standalone));
    },
  };
}
