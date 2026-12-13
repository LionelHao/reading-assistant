// Used only inside the isolated CLI or a test worker, before importing LangChain.
import { Socket } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

export function offlineOnly() {
  for (const key of Object.keys(process.env)) {
    if (/^(?:DEEPSEEK_|LANGCHAIN_|LANGSMITH_|READING_|OTEL_|OPENAI_)/.test(key)) delete process.env[key];
  }
  process.env.DEEPSEEK_BASE_URL = 'https://companion.invalid/v1';
  process.env.DEEPSEEK_MODEL = 'fixture';
  process.env.DEEPSEEK_API_KEY = 'offline-fixture';
  let receiver = null,
    blocked = 0;
  function reject() {
    blocked++;
    throw Error('离线进程禁止外部连接。');
  }
  Socket.prototype.connect = reject;
  syncBuiltinESMExports();
  globalThis.fetch = async (url, options) => {
    if (
      !receiver ||
      String(url) !== 'https://companion.invalid/v1/chat/completions' ||
      options?.method !== 'POST'
    )
      return reject();
    const body = JSON.parse(options.body);
    if (body.model !== 'fixture' || !Array.isArray(body.messages)) return reject();
    return receiver(body.messages);
  };
  return {
    get blocked() {
      return blocked;
    },
    async withReceiver(receive, run) {
      if (receiver || blocked) throw Error('离线环境异常。');
      receiver = receive;
      try {
        return await run();
      } finally {
        receiver = null;
      }
    },
  };
}
export function stream(content) {
  const data = JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] });
  return new Response('data: ' + data + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}
