import { childEnvironment } from '../src/main/infrastructure/child-environment.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  configureModelMetrics,
  flushMetrics,
  startModelMetrics,
} from '../src/main/ai/observability/metrics.ts';
import { createDiscussionTelemetry, recordModelResult } from '../src/main/discussion-telemetry.ts';
import { promptMetadata } from '../src/main/ai/prompts/index.ts';

const privateMarker = 'SENSITIVE_TEST_ONLY';
const result = {
  role: 'assistant',
  content: [{ type: 'text', text: privateMarker }],
  stopReason: 'stop',
  usage: { input: 13, output: 5, cacheRead: 2 },
};

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'reading-metrics-'));
  const env = process.env;
  process.env = {
    ...env,
    LANGSMITH_API_KEY: 'stub-key',
    LANGSMITH_PROJECT: 'reading-test',
    DEEPSEEK_MODEL: privateMarker,
    DEEPSEEK_BASE_URL: 'https://model.invalid/' + privateMarker,
    LANGSMITH_ENDPOINT: 'https://example.invalid',
    LANGSMITH_REVISION_ID: privateMarker,
    LANGCHAIN_PRIVATE_TAG: privateMarker,
    READING_LANGSMITH_METRICS: '0',
  };
  delete process.env.READING_LANGSMITH_MODE;
  const wire = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    wire.push({
      url,
      method: init.method,
      redirect: init.redirect,
      body: JSON.parse(Buffer.from(init.body).toString('utf8')),
    });
    return new Response('{}', { status: 200 });
  });
  configureModelMetrics(root);
  t.after(async () => {
    await flushMetrics();
    configureModelMetrics();
    process.env = env;
    await rm(root, { recursive: true, force: true });
  });
  return { root, wire, telemetry: createDiscussionTelemetry(join(root, 'discussion-traces.jsonl')) };
}

test('ambient tracing flags are disabled before a real LangChain runnable loads', () => {
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    let requests = 0;
    globalThis.fetch = async () => { requests++; return new Response('{}'); };
    await import('./src/main/ai/observability/bootstrap.ts');
    const { RunnableLambda } = await import('@langchain/core/runnables');
    const { isTracingEnabled } = await import('langsmith');
    await RunnableLambda.from(x => x).invoke('private');
    console.log(JSON.stringify([requests, isTracingEnabled()]));
  `,
    ],
    {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      env: {
        ...process.env,
        LANGSMITH_API_KEY: 'stub',
        LANGSMITH_TRACING: 'true',
        LANGSMITH_TRACING_V2: 'true',
        LANGCHAIN_TRACING: 'true',
        LANGCHAIN_TRACING_V2: 'true',
        LANGCHAIN_CALLBACKS_BACKGROUND: 'false',
      },
    },
  );
  assert.deepEqual(JSON.parse(output), [0, false]);
});

test('local opt-in content is isolated from remote metrics and discussion spans export once', async (t) => {
  const { root, wire, telemetry } = await setup(t);
  await telemetry.setContentEnabled(true);
  async function run() {
    const trace = telemetry.start(false);
    trace.event('reading.route', { route: 'book_direct', scope: 'current', title: privateMarker });
    trace.event('reading.supplement', { reason: 'weak_book_evidence' });
    trace.event('reading.delivery', {
      generatedCount: 1,
      answerGoal: 'mixed',
      evidencePlan: privateMarker,
      staleCitationCount: 2,
      missingVerificationCount: 1,
      partialCount: -2,
      raw: privateMarker,
    });
    trace.event('reading.citations', { citedCount: 2, resolvedCount: 2, unresolvedCount: 0 });
    await trace.stage('reading.graph', { node: 'route' }, async () => {});
    await trace.stage('reading.retrieval', { scope: privateMarker, candidateCount: 3 }, async (span) => {
      span.setAttribute('path', privateMarker);
    });
    await trace.stage('reading.model', { phase: 'answer', model: privateMarker }, async (span, observe) => {
      const model = startModelMetrics({ promptId: 'discussion.locate', promptHash: privateMarker });
      model.firstText();
      observe({
        requestBody: JSON.stringify({ messages: [privateMarker] }),
        response: {
          text: privateMarker,
          reasoning: privateMarker,
          stopReason: 'stop',
          tools: [{ index: 0, name: 'search_current_book', id: privateMarker, argumentsJson: privateMarker }],
        },
      });
      model.end(result);
      recordModelResult(span, result);
    });
    await trace.end('complete');
    await flushMetrics();
  }
  await run();
  assert.equal(wire.length, 0);
  process.env.READING_LANGSMITH_METRICS = '1';
  await run();
  assert.equal(wire.length, 1);
  const [{ url, method, redirect, body }] = wire;
  assert.equal(url, 'https://api.smith.langchain.com/runs/batch');
  assert.equal(method, 'POST');
  assert.equal(redirect, 'error');
  const [primary, graph, retrieval, model] = body.post;
  assert.equal(body.post.length, 4);
  assert.deepEqual(
    body.post.map((run) => run.run_type),
    ['chain', 'chain', 'retriever', 'llm'],
  );
  assert.equal(graph.name, 'reading.graph.route');
  assert.equal(graph.extra.metadata.node, 'route');
  for (const run of body.post) {
    assert.equal(run.trace_id, primary.id);
    assert.equal(run.session_name, 'reading-test');
    assert.deepEqual(run.inputs, {});
    assert.deepEqual(run.outputs, {});
    assert.equal(run.extra.runtime, undefined);
    if (run !== primary) {
      assert.equal(run.parent_run_id, primary.id);
      assert.ok(run.dotted_order.startsWith(primary.dotted_order + '.'));
    }
  }
  assert.equal(primary.extra.metadata.route, 'book_direct');
  assert.equal(primary.extra.metadata.supplementCount, 1);
  assert.equal(primary.extra.metadata.resolvedCount, 2);
  assert.equal(retrieval.extra.metadata.candidateCount, 3);
  assert.equal(retrieval.extra.metadata.scope, undefined);
  assert.equal(model.extra.metadata.promptHash, promptMetadata('discussion.locate').sha256);
  assert.equal(model.extra.metadata.modelHash, createHash('sha256').update(privateMarker).digest('hex'));
  assert.equal(model.extra.metadata.inputTokens, 13);
  assert.equal(model.extra.metadata.outputTokens, 5);
  assert.equal(model.extra.metadata.cacheReadTokens, 2);
  assert.ok(!JSON.stringify(wire).includes(privateMarker));
  assert.ok(!JSON.stringify(wire).includes('stub-key'));
  const [, current] = await telemetry.read();
  assert.ok(!current.includes(privateMarker));
  const local = JSON.parse(current.trim().split('\n').at(-1));
  assert.equal(local.version, 1);
  assert.deepEqual(local.spans[0].events.find((e) => e.name === 'reading.delivery').attributes, {
    generatedCount: 1,
    answerGoal: 'mixed',
    staleCitationCount: 2,
    missingVerificationCount: 1,
  });
  assert.doesNotMatch(
    JSON.stringify(wire),
    /reading\.delivery|staleCitationCount|missingVerificationCount|generatedCount|answerGoal/u,
  );
  const saved = await telemetry.readModelContent(
    local.traceId,
    local.spans.find((span) => span.name === 'reading.model').spanId,
  );
  assert.equal(saved.response.reasoning, privateMarker);
  await assert.rejects(stat(join(root, 'model-metrics.jsonl')), { code: 'ENOENT' });
});

test('standalone metrics rotate private files and remain available when LangSmith fails', async (t) => {
  const { root, wire } = await setup(t);
  const path = join(root, 'model-metrics.jsonl');
  await writeFile(path, 'x'.repeat(5 * 1024 * 1024), { mode: 0o600 });
  const model = startModelMetrics({ phase: 'chapter_extract', promptId: 'chapter.study' });
  model.firstText();
  model.end(result);
  model.end(result);
  await flushMetrics();
  assert.equal(wire.length, 0);
  assert.equal((await stat(path + '.1')).size, 5 * 1024 * 1024);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const entry = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(entry.phase, 'chapter_extract');
  assert.equal(entry.promptVersion, promptMetadata('chapter.study').version);
  assert.equal(entry.inputTokens, 13);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  process.env.READING_LANGSMITH_METRICS = '1';
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    wire.push({ url, body: JSON.parse(Buffer.from(init.body).toString('utf8')) });
    return new Response(privateMarker, { status: 403 });
  });
  const failure = startModelMetrics({ phase: privateMarker, promptId: privateMarker });
  failure.end({ ...result, stopReason: 'error', errorMessage: privateMarker });
  await flushMetrics();
  assert.equal(wire.length, 1);
  assert.equal(wire[0].body.post[0].error, 'failed');
  assert.equal(warnings.length, 1);
  assert.ok(!JSON.stringify({ wire, warnings }).includes(privateMarker));
  assert.ok(!(await readFile(path, 'utf8')).includes(privateMarker));
  delete process.env.LANGSMITH_API_KEY;
  startModelMetrics().end(result);
  await flushMetrics();
  assert.equal(wire.length, 1);
});

test('a rejected metrics batch cannot replay a graph or change its persisted answer', async (t) => {
  const { root, wire, telemetry } = await setup(t);
  const { createDiscussions } = await import('../src/main/discussion.js');
  const { createDiscussionStore } = await import('../src/main/discussion-store.js');
  const { createPortableRag } = await import('../src/main/portable-rag.js');
  process.env.READING_LANGSMITH_METRICS = '1';
  process.env.DEEPSEEK_API_KEY = 'model-key-should-not-leak';
  t.mock.method(console, 'warn', () => {});
  let calls = 0;
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    if (String(url).startsWith('https://model.invalid/')) {
      calls++;
      const frame = { choices: [{ delta: { content: privateMarker + ' [1]' }, finish_reason: 'stop' }] };
      return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    wire.push({ url, body: JSON.parse(Buffer.from(init.body).toString('utf8')) });
    return new Response(privateMarker, { status: 503 });
  });
  const library = {
    text: async () => ({
      item: { id: 'document', kind: 'txt', title: privateMarker },
      body: { text: privateMarker },
    }),
  };
  const store = createDiscussionStore(join(root, 'discussions'));
  const app = createDiscussions({ library, store, telemetry, portable: createPortableRag(library, {}) });
  const session = await app.create('document', { scope: 'selection', text: privateMarker });
  const response = await app.ask(
    session.id,
    '只看选区 ' + privateMarker,
    null,
    () => {},
    AbortSignal.timeout(5000),
  );
  await flushMetrics();
  assert.equal(calls, 1);
  assert.equal(response.turns[0].state, 'complete');
  assert.equal((await store.read(session.id)).turns[0].reply, privateMarker + ' [1]');
  assert.equal(wire.length, 1);
  const runs = wire[0].body.post;
  assert.equal(runs.filter((run) => run.run_type === 'llm').length, 1);
  assert.equal(runs.find((run) => run.run_type === 'llm').extra.metadata.promptId, 'portable.answer');
  assert.ok(runs.some((run) => run.name === 'reading.graph.portable'));
  assert.ok(!JSON.stringify(wire).includes(privateMarker));
  assert.ok(!JSON.stringify(wire).includes('model-key-should-not-leak'));
});

test('本地索引、OCR 和 gh 子进程不继承模型及追踪凭据', () => {
  const env = {
    PATH: '/usr/bin',
    GH_CONFIG_DIR: '/example',
    LANGSMITH_API_KEY: 'private',
    langchain_api_key: 'private',
    DEEPSEEK_API_KEY: 'private',
    OPENAI_API_KEY: 'private',
  };
  assert.deepEqual(childEnvironment(env), { PATH: '/usr/bin', GH_CONFIG_DIR: '/example' });
  assert.equal(env.LANGSMITH_API_KEY, 'private');
});
