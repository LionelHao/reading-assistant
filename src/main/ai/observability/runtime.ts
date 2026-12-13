import './bootstrap.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { convertToDottedOrderFormat } from 'langsmith/run_trees';
import type { RunCreate } from 'langsmith/schemas';
import { metricAttributes } from './attributes.ts';
import { sendRuns, traceSettings, type TraceSettings } from './transport.ts';

type Fields = Record<string, unknown>;
type Details = { inputs?: Fields; outputs?: Fields };
type Kind = 'chain' | 'tool' | 'retriever' | 'llm';
type Status = 'failed' | 'cancelled' | 'complete';
interface Trace {
  settings: TraceSettings;
  runs: RunCreate[];
  secrets: Set<string>;
  finished: boolean;
}
interface Step {
  trace: Trace;
  run: RunCreate & { id: string; start_time: number; dotted_order: string; trace_id: string };
  ended: boolean;
  provider?: 'deepseek';
}
const current = new AsyncLocalStorage<Step | undefined>();
const operations = new Set([
  'reading.discussion.ask',
  'reading.rag',
  'reading.rag.retrieve',
  'reading.rag.assess',
  'reading.rag.generate',
  'reading.rag.verify',
  'reading.model',
  'reading.graph',
  'reading.tool',
  'reading.retrieval',
  'reading.retrieval.embedding',
  'reading.retrieval.bm25',
  'reading.retrieval.vector',
  'reading.retrieval.fusion',
  'reading.retrieval.rerank',
  'reading.retrieval.selection',
  'reading.trial',
  'reading.web_import',
  'reading.archive',
  'reading.archive.segment',
  'reading.archive.distill',
  'reading.chapter',
  'reading.chapter.extract',
  'reading.chapter.merge',
  'reading.tool.rejected',
  'count_text',
  'count_occurrences',
  'search_reading_library',
  'search_current_book',
  'search_public_web',
  'offer_archive',
  'extract_web_article',
  'rewrite_book_queries',
]);

export function currentStep() {
  return current.getStore();
}

/** The local span records keep their v1 layout. Cloud runs use the actual async parent. */
export function startStep(name: string, kind: Kind, root?: Step): Step | undefined {
  try {
    const active = currentStep();
    const parent = root && active?.trace !== root.trace ? root : active;
    if (parent?.trace.finished || parent?.ended) return;
    const settings = parent ? parent.trace.settings : traceSettings();
    if (!settings) return;
    const trace: Trace = parent?.trace ?? { settings, runs: [], secrets: new Set(), finished: false };
    const id = randomUUID();
    const start = Date.now();
    const order = convertToDottedOrderFormat(start, id, trace.runs.length + 1).dottedOrder;
    const run: Step['run'] = {
      id,
      name: operations.has(name) ? name : 'reading.' + kind,
      run_type: kind,
      ...settings.destination,
      trace_id: parent?.run.trace_id ?? id,
      dotted_order: parent ? parent.run.dotted_order + '.' + order : order,
      ...(parent && { parent_run_id: parent.run.id }),
      start_time: start,
      inputs: {},
      outputs: {},
    };
    trace.runs.push(run);
    return { trace, run, ended: false };
  } catch {
    // Instrumentation can never be a prerequisite for executing a host operation.
    return undefined;
  }
}

export function withinStep<T>(step: Step | undefined, work: () => Promise<T>) {
  return current.run(step, work);
}

/** Explicit projections only. Never serialize a graph state, provider object, or raw exception. */
export function recordData(step: Step | undefined, read: () => Details) {
  if (!step || step.ended || step.trace.finished || step.trace.settings.mode !== 'full') return;
  try {
    const { inputs, outputs } = read();
    if (inputs) step.run.inputs = { ...step.run.inputs, ...inputs };
    if (outputs) step.run.outputs = { ...step.run.outputs, ...outputs };
  } catch {
    // An optional projection may fail. The underlying result must pass through unchanged.
  }
}

export function traceData(read: () => Details) {
  recordData(currentStep(), read);
}

export function endStep(step: Step | undefined, attributes: Fields = {}, status: Status = 'complete') {
  if (!step || step.ended || step.trace.finished) return;
  step.ended = true;
  const { trace, run } = step;
  try {
    const metadata = metricAttributes(attributes);
    const end = Math.max(run.start_time, Date.now());
    run.end_time = end;
    metadata.durationMs ??= end - run.start_time;
    if (run.name === 'reading.graph' && metadata.node) run.name += '.' + metadata.node;
    if (run.run_type === 'llm' && trace.settings.mode === 'full' && typeof run.inputs.model === 'string') {
      metadata.ls_model_name = run.inputs.model;
      metadata.ls_model_type = 'chat';
      if (step.provider) metadata.ls_provider = step.provider;
    }
    // The SDK's traceable wrapper normally populates usage_metadata in both locations.
    // Build it only from validated numeric counters, including in the content-free mode.
    if (
      run.run_type === 'llm' &&
      typeof metadata.inputTokens === 'number' &&
      typeof metadata.outputTokens === 'number'
    ) {
      const usage = {
        input_tokens: metadata.inputTokens,
        output_tokens: metadata.outputTokens,
        total_tokens: metadata.inputTokens + metadata.outputTokens,
        ...(typeof metadata.cacheReadTokens === 'number' && {
          input_token_details: { cache_read: metadata.cacheReadTokens },
        }),
      };
      run.extra = { metadata: { ...metadata, usage_metadata: usage } };
      if (trace.settings.mode === 'full') run.outputs = { ...run.outputs, usage_metadata: usage };
    } else run.extra = { metadata };
    if (status === 'cancelled' || metadata.stopReason === 'aborted') run.status = 'cancelled';
    else if (status === 'failed' || metadata.stopReason === 'error') run.error = 'failed';
    if (run.id === run.trace_id) {
      trace.finished = true;
      for (const child of trace.runs) {
        if (child.end_time === undefined) {
          child.end_time = end;
          child.status = 'interrupted';
        }
      }
      sendRuns(trace.settings, trace.runs, trace.secrets);
    }
  } catch {
    // Delivery is deliberately isolated from model success, cancellation and retry decisions.
  }
}

export async function traceStep<T>(
  name: string,
  kind: Exclude<Kind, 'llm'>,
  inputs: () => Fields,
  work: () => Promise<T>,
  outputs?: (value: T) => Fields,
): Promise<T> {
  const step = startStep(name, kind);
  if (!step) return work();
  recordData(step, () => ({ inputs: inputs() }));
  try {
    const result = await withinStep(step, work);
    if (outputs) recordData(step, () => ({ outputs: outputs(result) }));
    endStep(step);
    return result;
  } catch (error) {
    endStep(step, {}, error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failed');
    throw error;
  }
}
