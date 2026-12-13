import assert from 'node:assert/strict';
import test from 'node:test';
import { manifest, generate, mockStream, limit, reserve } from '../evals/companion-live/batch.js';
import { endpoint, model } from '../evals/companion-live/capture.js';
import { offlineOnly, stream } from '../evals/companions/offline.js';

const offline = offlineOnly();
process.env.DEEPSEEK_MODEL = model;
process.env.DEEPSEEK_BASE_URL = new URL(endpoint).origin;
const { streamModel } = await import('../src/main/llm.ts');
const { requests } = manifest();
const body = requests[0].body;

test('033 确认的清单按相同正文去重，输入、次数、金额与出站内容均受限', () => {
  assert.equal(new Set(requests.map((r) => r.sha)).size, 174);
  assert.equal(requests.flatMap((r) => r.refs).length, 201);
  assert.equal(new Set(requests.flatMap((r) => r.refs.map((ref) => ref.id))).size, 95);
  assert.ok(174 * reserve <= limit * 1e6);
  for (const r of requests) {
    assert.equal(r.body.tools.length, 0);
    assert.equal(r.body.max_tokens, 1024);
    assert.doesNotMatch(
      JSON.stringify(r.body),
      /offline-fixture|Authorization|Bearer |\/Users\/|https?:\/\//iu,
    );
  }
});

test('033 同一 LangChain 适配器发出已确认的完整正文，变更角色或主机则拒绝', async () => {
  let sends = 0;
  async function send(url, init) {
    sends++;
    assert.equal(String(url), endpoint);
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), body);
    return mockStream('演练');
  }
  const ok = await generate(streamModel, send, body);
  assert.deepEqual([ok.calls, ok.stop, ok.text, ok.usage.input], [1, null, '演练', 100]);
  const different = (req) => streamModel({ ...req, messages: req.messages.slice(1) });
  assert.equal((await generate(different, send, body)).stop, '发送边界拦截');
  process.env.DEEPSEEK_BASE_URL = 'https://blocked.invalid';
  try {
    assert.equal((await generate(streamModel, send, body)).stop, '发送边界拦截');
  } finally {
    process.env.DEEPSEEK_BASE_URL = new URL(endpoint).origin;
  }
  assert.equal(sends, 1);
  assert.equal(offline.blocked, 0);
});

test('033 用量缺失和超额、鉴权和限流均停止，不重试或返回异常正文', async () => {
  for (const [reply, stop] of [
    [stream('隐藏'), '用量缺失或无效'],
    [
      new Response((await mockStream('隐藏').text()).replace('prompt_tokens":100', 'prompt_tokens":12001'), {
        headers: { 'content-type': 'text/event-stream' },
      }),
      '用量超过单次预留',
    ],
    [new Response('隐藏', { status: 401 }), 'HTTP 401'],
    [new Response('隐藏', { status: 429 }), 'HTTP 429'],
    [new Response('隐藏', { status: 503 }), 'HTTP 503'],
  ]) {
    let calls = 0;
    const result = await generate(
      streamModel,
      async () => {
        calls++;
        return reply;
      },
      body,
    );
    assert.equal(calls, 1);
    assert.equal(result.stop, stop);
    assert.doesNotMatch(JSON.stringify(result), /隐藏/u);
  }
});
