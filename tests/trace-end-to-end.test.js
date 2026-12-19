import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussionTelemetry } from '../src/main/discussion-telemetry.ts';
import { createPortableRag } from '../src/main/portable-rag.js';
import { streamModel } from '../src/main/llm.ts';
import { configureModelMetrics, flushMetrics } from '../src/main/ai/observability/metrics.ts';
import { traceStep } from '../src/main/ai/observability/runtime.ts';
import { parseTraces } from '../src/renderer/trace-data.js';

const key = 'mock-sender-credential-2345';
const modelKey = 'mock-model-credential-2345';
const model = 'demo-chat-v2';
const usage = { prompt_tokens: 14, completion_tokens: 4, prompt_cache_hit_tokens: 3 };
function sse(delta, finish_reason = 'stop', done = true) {
  const payload = { choices: [{ delta, finish_reason }], usage };
  return new Response('data: ' + JSON.stringify(payload) + '\n\n' + (done ? 'data: [DONE]\n\n' : ''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function fixture(t, respond = () => sse({ content: '模拟回答' }), status = 200) {
  const root = await mkdtemp(join(tmpdir(), 'reading-trace-integration-'));
  const env = process.env;
  process.env = {
    ...env,
    READING_LANGSMITH_MODE: 'full',
    LANGSMITH_API_KEY: key,
    LANGSMITH_PROJECT: 'reading-integration',
    DEEPSEEK_BASE_URL: 'https://model.invalid/v1',
    DEEPSEEK_MODEL: model,
    DEEPSEEK_API_KEY: modelKey,
    LANGSMITH_ENDPOINT: 'https://untrusted.invalid',
    LANGSMITH_REVISION_ID: 'never-send-env',
  };
  const file = join(root, 'discussion-traces.jsonl');
  const telemetry = createDiscussionTelemetry(file);
  configureModelMetrics(root);
  const batches = [],
    requests = [],
    endpoints = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    endpoints.push(String(url));
    if (String(url) === 'https://model.invalid/v1/chat/completions') {
      const body = JSON.parse(init.body);
      requests.push(body);
      return respond(body, requests.length, init.signal);
    }
    assert.equal(String(url), 'https://api.smith.langchain.com/runs/batch');
    assert.equal(init.redirect, 'error');
    batches.push(JSON.parse(Buffer.from(init.body).toString()).post);
    return new Response('{}', { status });
  });
  t.after(async () => {
    await flushMetrics();
    configureModelMetrics();
    process.env = env;
    await rm(root, { recursive: true, force: true });
  });
  const call = async (input, signal = new AbortController().signal) => {
    const result = await streamModel({
      messages: [{ role: 'user', content: input }],
      signal,
      tools: [],
      toolChoice: 'none',
      phase: 'model_test',
    }).result();
    await flushMetrics();
    return result;
  };
  const store = createDiscussionStore(join(root, 'sessions'));
  const library = {
    text: async () => ({
      item: { id: 'book', title: '示例', kind: 'txt' },
      body: { text: '选中的句子。绝不出站的邻句' },
    }),
  };
  return { root, batches, requests, endpoints, file, telemetry, store, library, call };
}

function verifyTree(runs) {
  const [root] = runs;
  const byId = new Map(runs.map((r) => [r.id, r]));
  assert.equal(byId.size, runs.length);
  assert.equal(root.parent_run_id, undefined);
  for (const run of runs) {
    assert.equal(run.trace_id, root.id);
    assert.equal(run.session_name, 'reading-integration');
    assert.ok(run.dotted_order.endsWith(run.id));
    assert.ok(run.end_time >= run.start_time);
    if (run !== root) {
      const parent = byId.get(run.parent_run_id);
      assert.ok(parent);
      assert.equal(run.dotted_order.slice(0, run.dotted_order.lastIndexOf('.')), parent.dotted_order);
      assert.ok(parent.start_time <= run.start_time && parent.end_time >= run.end_time);
    }
  }
  return (run) => byId.get(run.parent_run_id);
}

test('显式模式优先，缺少配置或密钥时无远程请求，旧开关只发指标', async (t) => {
  const f = await fixture(t);
  const input = '秘密正文';
  delete process.env.READING_LANGSMITH_MODE;
  delete process.env.READING_LANGSMITH_METRICS;
  await f.call(input);
  process.env.READING_LANGSMITH_METRICS = '1';
  for (const mode of ['off', '', 'FULL', 'misspelled']) {
    process.env.READING_LANGSMITH_MODE = mode;
    await f.call(input);
  }
  process.env.READING_LANGSMITH_MODE = 'full';
  delete process.env.LANGSMITH_API_KEY;
  await f.call(input);
  assert.equal(f.endpoints.length, 6);
  assert.equal(f.batches.length, 0);
  process.env.LANGSMITH_API_KEY = key;
  delete process.env.READING_LANGSMITH_MODE;
  await f.call(input);
  process.env.READING_LANGSMITH_MODE = 'metrics';
  await f.call(input);
  assert.equal(f.batches.length, 2);
  for (const [run] of f.batches) {
    assert.deepEqual(run.inputs, {});
    assert.deepEqual(run.outputs, {});
    assert.equal(run.extra.metadata.inputTokens, 14);
    assert.equal(run.extra.metadata.usage_metadata.total_tokens, 18);
  }
  assert.doesNotMatch(JSON.stringify(f.batches), /秘密正文|模拟回答|demo-chat-v2|never-send-env/);
});

test('实际讨论图将两次模型、工具和两路检索连成一条 trace，完整消息逐字段一致', async (t) => {
  const args = JSON.stringify({ query: '检索内容', source: 'all' });
  const f = await fixture(t, (_body, n) =>
    n === 1
      ? sse(
          {
            tool_calls: [
              { index: 0, id: 'search-42', function: { name: 'search_reading_library', arguments: args } },
            ],
          },
          'tool_calls',
        )
      : sse({ content: '结论来自书架 [2] 和笔记 [3]。' }),
  );
  const shelf = {
    search: async (_q, options) =>
      options.only ? [] : [{ kind: 'library', title: '书架', document: 'other', text: '书架命中', page: 9 }],
  };
  const projects = {
    search: async () => ({ hits: [{ kind: 'project', title: '笔记', text: '项目命中', locator: 'L1' }] }),
  };
  const app = createDiscussions({ ...f, shelf, projects });
  const session = await app.create('book', { text: '选中的句子。' });
  const question = '查找其他资料，对照说明';
  const turn = (await app.ask(session.id, question, null, () => {}, AbortSignal.timeout(5000))).turns[0];
  assert.equal(turn.state, 'complete', turn.error);
  await flushMetrics();
  assert.equal(f.requests.length, 2);
  assert.equal(f.batches.length, 1);
  const [runs] = f.batches;
  const parent = verifyTree(runs);
  assert.equal(runs[0].inputs.question, question);
  assert.equal(runs[0].outputs.reply, turn.reply);
  const llms = runs.filter((r) => r.run_type === 'llm');
  assert.deepEqual(
    llms.map((r) => parent(r).name),
    ['reading.graph.answer', 'reading.graph.grounded_answer'],
  );
  for (const [index, llm] of llms.entries()) {
    assert.deepEqual(llm.inputs, f.requests[index]);
    assert.equal(llm.extra.metadata.ls_model_name, model);
    assert.equal(llm.extra.metadata.promptId, 'discussion.system');
    assert.equal(llm.outputs.usage_metadata.total_tokens, 18);
    assert.deepEqual(llm.outputs.usage_metadata, llm.extra.metadata.usage_metadata);
    assert.equal(llm.outputs.usage_metadata.input_token_details.cache_read, 3);
  }
  assert.equal(llms[0].outputs.choices[0].message.tool_calls[0].function.arguments, args);
  assert.equal(llms[1].outputs.choices[0].message.content, turn.reply);
  const tool = runs.find((r) => r.run_type === 'tool');
  assert.equal(tool.name, 'search_reading_library');
  assert.equal(parent(tool).name, 'reading.graph.tools');
  assert.equal(tool.inputs.tool_call_id, 'search-42');
  assert.match(JSON.stringify(tool.outputs), /书架命中/);
  const hits = runs.filter((r) => r.run_type === 'retriever' && parent(r) === tool);
  assert.equal(hits.length, 2);
  assert.deepEqual(
    hits.map((r) => r.outputs.documents[0].page_content).sort(),
    ['书架命中', '项目命中'].sort(),
  );
  const local = await readFile(f.file, 'utf8');
  assert.doesNotMatch(local, /结论来自|书架命中|项目命中|查找其他资料|demo-chat-v2/);
  assert.ok(!(await readdir(f.root)).includes('model-content'));
});

test('079 普通讨论在查阅后和追问时仍能从本机时间线打开模型输入输出', async (t) => {
  const args = JSON.stringify({ source: 'shelf', query: '晨光' });
  const f = await fixture(t, (_, n) =>
    n === 1
      ? sse(
          { tool_calls: [{ index: 0, id: 'lookup', function: { name: 'search', arguments: args } }] },
          'tool_calls',
        )
      : sse({ content: '回答' + n, reasoning_content: '本机字段' + n }),
  );
  const app = createDiscussions({
    ...f,
    companionSettings: {
      read: async () => ({ defaultId: 'boyuan', sources: { current: true, shelf: true } }),
    },
    shelf: {
      search: async () => [{ kind: 'library', document: 'other', title: '书', text: '未引用的清晨原文' }],
    },
  });
  const { id } = await app.create('book', { text: '选中的句子。' });
  async function ask(question) {
    const session = await app.ask(id, question, null, () => {}, AbortSignal.timeout(5000));
    const turn = session.turns.at(-1);
    assert.equal(turn.state, 'complete', turn.error);
    assert.equal(turn.agentVersion, 1);
  }
  await f.telemetry.setContentEnabled(true);
  await ask('找找书架上的晨光');
  await ask('接着说说');
  await f.telemetry.setContentEnabled(false);
  await ask('不记录这一轮');
  await flushMetrics();
  assert.equal(f.requests.length, 4);
  assert.match(JSON.stringify(f.requests[1]), /未引用的清晨原文/);
  assert.match(JSON.stringify(f.requests[2]), /回答2/);
  assert.doesNotMatch(JSON.stringify(f.batches), /未引用的清晨原文|本机字段/);
  assert.equal(f.batches.length, 3);
  const reopened = createDiscussionTelemetry(f.file);
  const jsonl = await reopened.read();
  assert.doesNotMatch(jsonl.join(''), /晨光|清晨原文|回答2|本机字段/);
  const calls = parseTraces(jsonl)
    .traces.reverse()
    .flatMap((trace) =>
      trace.steps.filter((s) => s.name === 'reading.model').map((step) => ({ ...step, id: trace.id })),
    );
  assert.deepEqual(
    calls.map((call) => call.hasContent),
    [true, true, true, false],
  );
  const saved = await Promise.all(calls.map((call) => reopened.readModelContent(call.id, call.spanId)));
  assert.equal(saved[3], null);
  assert.doesNotMatch(JSON.stringify(saved), /mock-model-credential|mock-sender-credential|不记录这一轮/);
  assert.deepEqual(JSON.parse(saved[0].requestBody), f.requests[0]);
  assert.equal(saved[0].response.tools[0].argumentsJson, args);
  for (const i of [1, 2]) {
    assert.deepEqual(JSON.parse(saved[i].requestBody), f.requests[i]);
    assert.equal(saved[i].response.reasoning, '本机字段' + (i + 1));
    assert.equal(saved[i].response.text, '回答' + (i + 1));
  }
});

test('079 历史压缩与后续作答分别记录，摘要仅留本机，不启用远程记录', async (t) => {
  const f = await fixture(t, (_, n) => sse({ content: n === 1 ? '合成的压缩摘要' : '接续回答' }));
  process.env.READING_LANGSMITH_MODE = 'off';
  const app = createDiscussions({
    ...f,
    companionSettings: {
      read: async () => ({ defaultId: 'boyuan', sources: { current: true, shelf: true } }),
    },
  });
  const { id } = await app.create('book', { text: '选中的句子。' });
  await f.store.update(id, (session) =>
    session.turns.push({
      id: 'prior',
      state: 'complete',
      question: '最初的问题',
      reply: '旧讨论'.repeat(8500),
      sources: [],
    }),
  );
  await f.telemetry.setContentEnabled(true);
  const session = await app.ask(id, '继续分析', null, () => {}, AbortSignal.timeout(5000));
  assert.equal(session.turns.at(-1).state, 'complete');
  await flushMetrics();
  assert.equal(f.batches.length, 0);
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[0].messages[1].content, /最初的问题/);
  assert.match(f.requests[1].messages[1].content, /合成的压缩摘要/);
  const [trace] = parseTraces(await f.telemetry.read()).traces;
  const calls = trace.steps.filter((step) => step.name === 'reading.model');
  assert.deepEqual(
    calls.map((step) => step.attributes.promptId),
    ['agent.compress', 'agent.answer'],
  );
  for (const [i, step] of calls.entries()) {
    assert.equal(step.hasContent, true);
    const saved = await f.telemetry.readModelContent(trace.id, step.spanId);
    assert.deepEqual(JSON.parse(saved.requestBody), f.requests[i]);
    assert.equal(saved.response.text, i === 0 ? '合成的压缩摘要' : '接续回答');
  }
});

test('并发讨论根节点独立，选区限制同样约束云端内容，本机记录开关可独立启用', async (t) => {
  const f = await fixture(t, async (body) => {
    const { question } = JSON.parse(body.messages.at(-1).content);
    return sse({ content: question + ' [1]' });
  });
  await f.telemetry.setContentEnabled(true);
  const app = createDiscussions({ ...f, portable: createPortableRag(f.library, {}) });
  const ids = await Promise.all(
    ['甲', '乙'].map(async (label) => {
      const s = await app.create('book', { text: '选中的句子。', sourceSuffix: '绝不出站的邻句' });
      await f.store.update(s.id, (x) =>
        x.turns.push({
          state: 'complete',
          id: 'prior',
          question: '前一轮',
          reply: '禁止外传的历史',
          sources: [],
        }),
      );
      return app.ask(s.id, '只看选区，问题' + label, null, () => {}, AbortSignal.timeout(5000));
    }),
  );
  assert.ok(ids.every((s) => s.turns.at(-1).state === 'complete'));
  await flushMetrics();
  assert.equal(f.batches.length, 2);
  assert.notEqual(f.batches[0][0].id, f.batches[1][0].id);
  for (const runs of f.batches) {
    verifyTree(runs);
    const text = JSON.stringify(runs);
    assert.doesNotMatch(text, /禁止外传的历史|绝不出站的邻句|前一轮/);
    assert.ok(text.includes('问题甲') !== text.includes('问题乙'));
    assert.equal(runs.filter((r) => r.run_type === 'llm').length, 1);
  }
  assert.equal((await readdir(join(f.root, 'model-content'))).length, 2);
});

test('脱敏覆盖输出、请求和工具 JSON，网络失败不重放，模型原文及本地指标互不影响', async (t) => {
  const f = await fixture(
    t,
    () => sse({ content: '显示正文 ' + key + ' Authorization: Bearer SOME_CREDENTIAL' }),
    503,
  );
  t.mock.method(console, 'warn', () => {});
  const result = await f.call(
    JSON.stringify({
      content: '完整问题 ' + modelKey,
      api_key: 'HIDDEN_API_KEY',
      password: 'HIDDEN_PASSWORD',
    }),
  );
  assert.equal(result.stopReason, 'stop');
  assert.ok(result.content[0].text.includes(key));
  assert.equal(f.requests.length, 1);
  assert.equal(f.batches.length, 1);
  const text = JSON.stringify(f.batches);
  assert.match(text, /完整问题/);
  assert.match(text, /显示正文/);
  assert.doesNotMatch(
    text,
    /mock-sender-credential|mock-model-credential|HIDDEN_|SOME_CREDENTIAL|never-send-env|model\.invalid/,
  );
  assert.doesNotMatch(
    await readFile(join(f.root, 'model-metrics.jsonl'), 'utf8'),
    /完整问题|显示正文|demo-chat-v2/,
  );
});

test('断流保存实际提示和局部输出，生成失败不带异常正文', async (t) => {
  const f = await fixture(t, () => sse({ content: '部分已接收' }, null, false));
  const result = await f.call('中断前提问');
  assert.equal(result.stopReason, 'error');
  const [[run]] = f.batches;
  assert.equal(run.error, 'failed');
  assert.equal(run.inputs.messages[0].content, '中断前提问');
  assert.equal(run.outputs.choices[0].message.content, '部分已接收');
  assert.doesNotMatch(JSON.stringify(run), /模型事件流提前断开/);
});

test('切换关闭后丢弃正在进行的 full 批次，失败的观测投影不能重复业务', async (t) => {
  const f = await fixture(t);
  let executions = 0;
  await traceStep(
    'reading.trial',
    'chain',
    () => {
      throw new Error('private');
    },
    async () => {
      executions++;
      await f.call('处理中');
      process.env.READING_LANGSMITH_MODE = 'off';
    },
  );
  await flushMetrics();
  assert.equal(executions, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(f.batches.length, 0);
});

test('Agent Local 的根、子运行使用相同的 SDK 地址，混用旧项目或切换环境时不发送', async (t) => {
  const f = await fixture(t);
  const env = process.env;
  env.LANGSMITH_AGENT_ID = 'reading-assistant';
  env.LANGSMITH_AGENT_ENVIRONMENT = 'local';
  await f.call('与旧项目名冲突');
  delete env.LANGSMITH_PROJECT;
  delete env.LANGSMITH_AGENT_ENVIRONMENT;
  await f.call('环境缺失');
  env.LANGSMITH_AGENT_ENVIRONMENT = 'unknown';
  await f.call('环境错误');
  env.LANGSMITH_AGENT_ENVIRONMENT = 'local';
  await traceStep(
    'reading.trial',
    'chain',
    () => ({}),
    async () => {
      await f.call('运行中切换环境');
      env.LANGSMITH_AGENT_ENVIRONMENT = 'production';
    },
  );
  assert.equal(f.batches.length, 0);
  env.LANGSMITH_AGENT_ENVIRONMENT = 'local';
  for (const mode of ['full', 'metrics']) {
    env.READING_LANGSMITH_MODE = mode;
    await traceStep(
      'reading.trial',
      'chain',
      () => ({}),
      () => f.call('本地环境'),
    );
    await flushMetrics();
    const runs = f.batches.at(-1);
    assert.deepEqual(
      runs.map((run) => run.name),
      ['reading.trial', 'reading.model'],
    );
    for (const run of runs) {
      assert.equal(run.address, 'lrn:agents/reading-assistant/environments/local');
      assert.ok(!('session_name' in run) && !('session_id' in run));
    }
    if (mode === 'full') assert.equal(runs[1].inputs.messages[0].content, '本地环境');
    else assert.doesNotMatch(JSON.stringify(runs), /本地环境/);
  }
  assert.equal(f.batches.length, 2);
  assert.equal(f.requests.length, 6);
});
