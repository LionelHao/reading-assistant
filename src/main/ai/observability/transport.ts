import './bootstrap.ts';
import { AgentAddress, Client } from 'langsmith';
import type { RunCreate } from 'langsmith/schemas';
import { modelConfiguration, webSearchConfiguration } from '../../model-settings.ts';
import { redactPayload } from './redaction.ts';

export interface TraceSettings {
  mode: 'metrics' | 'full';
  key: string;
  destination: { address: AgentAddress; session_name?: never } | { session_name: string; address?: never };
}

function configuredMode(env: NodeJS.ProcessEnv) {
  return env.READING_LANGSMITH_MODE?.trim() ?? (env.READING_LANGSMITH_METRICS === '1' ? 'metrics' : 'off');
}

export function traceSettings(env: NodeJS.ProcessEnv = process.env): TraceSettings | undefined {
  const mode = configuredMode(env);
  const key = env.LANGSMITH_API_KEY?.trim();
  if (!key || (mode !== 'metrics' && mode !== 'full')) return;
  const id = env.LANGSMITH_AGENT_ID;
  const environment = env.LANGSMITH_AGENT_ENVIRONMENT;
  if (id === undefined && environment === undefined) {
    return { mode, key, destination: { session_name: env.LANGSMITH_PROJECT?.trim() || 'reading-assistant' } };
  }
  // An explicit session_name overrides the SDK's environment-based Agent address.
  if (!id || !environment || env.LANGSMITH_PROJECT || env.LANGCHAIN_PROJECT || env.LANGCHAIN_SESSION) return;
  try {
    return { mode, key, destination: { address: new AgentAddress(id, environment) } };
  } catch {
    // SDK validation errors may echo arbitrary environment values.
    return;
  }
}

/** Surface an incorrect development setup without ever printing environment values. */
export function traceStatus(env: NodeJS.ProcessEnv = process.env) {
  const mode = configuredMode(env);
  if (mode === 'off') return 'LangSmith 远程追踪已关闭。';
  if (mode !== 'metrics' && mode !== 'full') return 'READING_LANGSMITH_MODE 无效，已关闭远程追踪。';
  if (!env.LANGSMITH_API_KEY?.trim()) return '未配置 LANGSMITH_API_KEY，已关闭远程追踪。';
  if (!traceSettings(env)) return 'LangSmith Agent ID 或环境无效，或与项目名冲突，已关闭远程追踪。';
  return mode === 'full'
    ? 'LangSmith full 已启用，提示词、阅读证据、工具调用和模型回复将上传到云端项目。'
    : 'LangSmith metrics 已启用，仅上传运行指标。';
}

const pending = new Set<Promise<void>>();
let warned = false;
function warn() {
  if (!warned) console.warn('LangSmith 追踪未送达，本地功能不受影响。');
  warned = true;
}

export function sendRuns(settings: TraceSettings, runs: RunCreate[], secrets: Set<string>) {
  try {
    const active = traceSettings();
    if (
      !active ||
      active.key !== settings.key ||
      active.mode !== settings.mode ||
      active.destination.session_name !== settings.destination.session_name ||
      active.destination.address?.id !== settings.destination.address?.id ||
      active.destination.address?.environment !== settings.destination.address?.environment
    )
      return;
    if (pending.size >= 16) return warn();
    const full = settings.mode === 'full';
    const secretValues = [
      ...secrets,
      settings.key,
      modelConfiguration().apiKey,
      process.env.DEEPSEEK_API_KEY,
      webSearchConfiguration().apiKey,
      process.env.DEEPSEEK_SEARCH_API_KEY,
      process.env.LANGCHAIN_API_KEY,
      process.env.OPENAI_API_KEY,
      process.env.GITHUB_TOKEN,
      process.env.GH_TOKEN,
    ].filter((s): s is string => Boolean(s));
    const target = settings.destination.address?.id ?? settings.destination.session_name;
    if (redactPayload({ project: target }, secretValues).project !== target) return warn();
    // Run names, identifiers and metadata come from the closed runtime vocabulary.
    // Redact all user-controlled projections before any object reaches the SDK.
    const batch = runs.map((run) => {
      const safe: RunCreate = { ...run, inputs: {}, outputs: {} };
      if (full) {
        safe.inputs = redactPayload(run.inputs, secretValues);
        safe.outputs = redactPayload(run.outputs ?? {}, secretValues);
        if (run.extra?.metadata) safe.extra = { metadata: redactPayload(run.extra.metadata, secretValues) };
      }
      return safe;
    });
    const client = new Client({
      apiKey: settings.key,
      apiUrl: 'https://api.smith.langchain.com',
      debug: false,
      hideInputs: !full,
      hideOutputs: !full,
      hideMetadata: false,
      omitTracedRuntimeInfo: true,
      autoBatchTracing: false,
      tracingMode: 'langsmith',
      timeout_ms: full ? 8000 : 1200,
      callerOptions: { maxRetries: 0 },
      fetchOptions: { redirect: 'error' },
      disablePromptCache: true,
    });
    const task = client.batchIngestRuns({ runCreates: batch }).catch(warn);
    pending.add(task);
    void task.finally(() => pending.delete(task));
  } catch {
    warn();
  }
}

export function pendingTraces() {
  return [...pending];
}
