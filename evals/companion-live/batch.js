import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { fingerprint } from '../companions/dataset.js';
import { endpoint, maxInput, maxOutput } from './capture.js';

export const digest = 'deefb94c21c49e5bb4cfbe54984bc0b803c4e47031f9f3e9144039b7e4de10a4';
export const limit = 6;
export const reserve = maxInput * 2 + maxOutput * 8; // micro-RMB
export function manifest() {
  const html = readFileSync(
    new URL('../../docs/validation/companion-regression/preview.html', import.meta.url),
    'utf8',
  );
  const data = JSON.parse(html.match(/<script id="manifest" type="application\/json">(.+?)<\/script>/su)[1]);
  if (
    fingerprint(data) !== digest ||
    data.endpoint !== endpoint ||
    data.requests.length !== 174 ||
    data.requests.length * reserve > limit * 1e6 ||
    data.requests.some(
      ({ body, sha }) =>
        fingerprint(body) !== sha ||
        body.max_tokens !== maxOutput ||
        Buffer.byteLength(JSON.stringify(body)) > 10000,
    )
  )
    throw Error('外发预览或预算不一致');
  return data;
}

export function mockStream(text) {
  const event = {
    choices: [{ delta: { content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  };
  return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

// The worker handles only validated entries. The LangChain request is checked
// before adding the experiment output ceiling. No error bodies leave this layer.
export async function generate(streamModel, send, approved) {
  const start = performance.now();
  let calls = 0,
    http,
    blocked = false;
  const prior = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (
      calls ||
      String(url) !== endpoint ||
      init?.method !== 'POST' ||
      init.redirect !== 'error' ||
      !isDeepStrictEqual({ ...JSON.parse(init.body), max_tokens: maxOutput }, approved)
    ) {
      blocked = true;
      throw Error('未获批准的请求');
    }
    calls++;
    const response = await send(url, { ...init, body: JSON.stringify(approved) });
    http = response.status;
    return response;
  };
  try {
    const messages = approved.messages.map((m) =>
      m.role === 'assistant'
        ? { role: 'assistant', content: [{ type: 'text', text: m.content }], stopReason: 'stop' }
        : m,
    );
    const result = await streamModel({
      messages,
      tools: [],
      toolChoice: 'none',
      signal: AbortSignal.timeout(65000),
    }).result();
    const usage = result.usage;
    let stop = null;
    if (blocked || calls !== 1) stop = '发送边界拦截';
    else if (!http) stop = '网络连接失败或超时';
    else if (http !== 200) stop = 'HTTP ' + http;
    else if (!['stop', 'length'].includes(result.stopReason)) stop = '服务响应格式异常或中断';
    else if (
      !usage ||
      !Number.isSafeInteger(usage.input) ||
      !Number.isSafeInteger(usage.output) ||
      usage.input <= 0 ||
      usage.output < 0
    )
      stop = '用量缺失或无效';
    else if (usage.input > maxInput || usage.output > maxOutput) stop = '用量超过单次预留';
    const text =
      stop || result.stopReason !== 'stop' ? undefined : result.content.map((b) => b.text).join('');
    return {
      calls,
      http,
      stop,
      usage,
      reason: result.stopReason,
      ms: Math.round(performance.now() - start),
      text,
    };
  } finally {
    globalThis.fetch = prior;
  }
}
