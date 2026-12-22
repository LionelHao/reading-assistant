import { offlineOnly, stream } from '../companions/offline.js';
import { hash } from './suite.js';
const stages = ['answer', 'judge', 'verify'];
export function settings(env) {
  const base = URL.parse(env.NATURAL_EVAL_BASE_URL);
  if (
    !base ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !/^\/(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]*$/i.test(base.pathname) ||
    !(
      base.protocol === 'https:' ||
      (base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
    )
  )
    throw Error('请指定允许的服务 NATURAL_EVAL_BASE_URL，使用 HTTPS 或本机回环地址。');
  const models = Object.fromEntries(
    stages.map((stage) => [stage, env['NATURAL_EVAL_' + stage.toUpperCase()]]),
  );
  if (stages.some((k) => !models[k] || !/^[-a-z0-9._:/]{1,120}$/i.test(models[k])))
    throw Error('请在环境中设置 NATURAL_EVAL_ANSWER、NATURAL_EVAL_JUDGE、NATURAL_EVAL_VERIFY 三个模型名。');
  return { base: base.href.replace(/\/+$/, ''), models };
}
export const mockSettings = {
  base: 'https://companion.invalid/v1',
  models: { answer: 'fixture', judge: 'fixture', verify: 'fixture' },
};
export function configure(plan, approval, env = process.env) {
  if (
    !plan.dry &&
    (approval !== hash(plan) ||
      hash(settings(env)) !== hash(plan.service) ||
      !env.NATURAL_EVAL_API_KEY?.trim())
  )
    throw Error('范围指纹、服务设置或专用密钥不符。请核对本机授权计划。');
  const key = plan.dry ? 'offline-fixture' : env.NATURAL_EVAL_API_KEY;
  for (const k of Object.keys(env))
    if (/^(?:DEEPSEEK_|LANGCHAIN_|LANGSMITH_|READING_|OTEL_|OPENAI_|NATURAL_EVAL_API_KEY)/.test(k))
      delete env[k];
  env.DEEPSEEK_API_KEY = key;
  env.DEEPSEEK_BASE_URL = plan.service.base;
}
export function guardedFetch(plan, send, ledger) {
  const { base, models } = plan.service;
  let busy = false;
  return async (url, options) => {
    const stage = ledger.stage;
    if (ledger.stop) throw Error(ledger.stop);
    if (
      !stages.includes(stage) ||
      busy ||
      String(url) !== base + '/chat/completions' ||
      options?.redirect !== 'error' ||
      options?.method !== 'POST' ||
      typeof options.body !== 'string'
    ) {
      ledger.stop = '已拦截越界或并行调用';
      throw Error(ledger.stop);
    }
    const body = JSON.parse(options.body);
    if (
      body.model !== models[stage] ||
      !Array.isArray(body.messages) ||
      !plan.ids.includes(ledger.id) ||
      (stage !== 'answer' &&
        (body.tools?.length || body.messages.length !== 2 || body.messages[1].content !== ledger.packet))
    ) {
      ledger.stop = '模型、题号或消息范围不符';
      throw Error(ledger.stop);
    }
    if (ledger.calls.length >= plan.limit) {
      ledger.stop = '调用预算已用尽';
      throw Error(ledger.stop);
    }
    if (stage === 'answer') ledger.wire.push({ messages: body.messages, tools: body.tools ?? [] });
    const row = {
      id: ledger.id,
      variant: ledger.variant,
      stage,
      model: body.model,
      bytes: Buffer.byteLength(options.body),
      start: Date.now(),
    };
    ledger.calls.push(row);
    busy = true;
    try {
      const response = await send(url, options);
      if (!response.ok) ledger.stop = '服务请求失败，已停止';
      return response;
    } catch {
      ledger.stop = '连接失败，已停止';
      throw Error(ledger.stop);
    } finally {
      row.openMs = Date.now() - row.start;
      busy = false;
    }
  };
}

// Dedicated CLI process. Install transport restrictions before loading any model.
export async function transport(plan, approval, fn) {
  const offline = plan.dry ? offlineOnly() : null;
  configure(plan, approval);
  const ledger = { calls: [], wire: [], stage: 'idle', stop: null };
  const send = globalThis.fetch;
  globalThis.fetch = guardedFetch(plan, send, ledger);
  const { streamModel } = await import('../../src/main/llm.ts');
  const { prompt } = await import('../../src/main/ai/prompts/index.ts');
  const system = prompt('evaluation.criterion');
  function activate(stage) {
    process.env.DEEPSEEK_MODEL = plan.service.models[stage];
    ledger.stage = stage;
  }
  const port = {
    ledger,
    start(id, variant) {
      ledger.id = id;
      ledger.variant = variant;
      ledger.wire = [];
      activate('answer');
    },
    async decide(stage, packet) {
      activate(stage);
      ledger.packet = JSON.stringify(packet);
      const msg = await streamModel({
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: ledger.packet },
        ],
        tools: [],
        toolChoice: 'none',
        signal: AbortSignal.timeout(120000),
        maxOutputTokens: 4096,
        localMetricsOnly: true,
        phase: 'evaluation',
        promptId: 'evaluation.criterion',
      }).result();
      ledger.packet = undefined;
      ledger.stage = 'idle';
      if (msg.stopReason !== 'stop') {
        if (!ledger.stop) ledger.stop = '裁判未完成，保留已有记录';
        throw Error(ledger.stop);
      }
      return msg.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('');
    },
  };
  // Fixtures exercise application and judge transport. Never publish fixture scores.
  function mock(messages) {
    if (ledger.stage === 'answer') {
      if (['R01', 'R02'].includes(ledger.id)) return stream('【追问】这是否意味着别的问题？');
      if (ledger.id === 'R03') return stream(JSON.stringify({ action: 'stop' }));
      if (ledger.id === 'R04') return stream(JSON.stringify({ title: '离线', markdown: '提炼样本。' }));
      if (/"shared"\s*:\s*true/.test(messages[1]?.content)) return stream('READY');
      return stream('离线联调样本。');
    }
    const input = JSON.parse(messages[1].content);
    const [source, reference] = Object.entries(input.references)[0];
    return stream(
      JSON.stringify(
        input.rules.map((r) => ({
          id: r.id,
          decision: 'unknown',
          quote: input.answer.slice(0, 10),
          source,
          reference: reference.slice(0, 10),
          reason: '离线联调，不作判定',
          flags: [],
        })),
      ),
    );
  }
  if (offline) return offline.withReceiver(mock, () => fn(port));
  return fn(port);
}
