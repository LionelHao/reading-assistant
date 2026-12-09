import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReadingRequest } from '../src/main/reading-request.ts';
import { testConnection } from '../src/main/application/model-test.ts';
import { importArticle } from '../src/main/web-import.js';
import { distillViewpoint, suggestArchive } from '../src/main/archive-agent.js';
import { runChapter } from '../src/main/ai/graphs/chapter.ts';
import { streamModel } from '../src/main/llm.ts';
import { prompt, promptMetadata } from '../src/main/ai/prompts/index.ts';
import { flushMetrics } from '../src/main/ai/observability/metrics.ts';
import { createDiscussionTelemetry, recordModelResult } from '../src/main/discussion-telemetry.ts';

const signal = () => new AbortController().signal;
const eventHeaders = { 'content-type': 'text/event-stream' };
const tool = (id, name, args) => ({ index: 0, id, function: { name, arguments: JSON.stringify(args) } });

// Exercise the production graph, model adapter and LangSmith serializer. No endpoint is reachable.
function offline(t, answer) {
  const previous = process.env;
  process.env = {
    ...previous,
    READING_LANGSMITH_MODE: 'full',
    LANGSMITH_API_KEY: 'sdk-synthetic-key',
    LANGSMITH_PROJECT: 'workflow-offline',
    DEEPSEEK_API_KEY: 'provider-synthetic-key',
    DEEPSEEK_BASE_URL: 'https://model.invalid',
    DEEPSEEK_MODEL: 'workflow-model',
  };
  const requests = [];
  const batches = [];
  const unexpected = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) === 'https://api.smith.langchain.com/runs/batch') {
      batches.push(JSON.parse(Buffer.from(init.body).toString('utf8')).post);
      return new Response('{}');
    }
    if (String(url) !== 'https://model.invalid/chat/completions') {
      unexpected.push(String(url));
      throw new Error('Unexpected endpoint');
    }
    const request = JSON.parse(init.body);
    requests.push(request);
    const reply = await answer(request, init.signal);
    if (reply instanceof Response) return reply;
    const delta = typeof reply === 'string' ? { content: reply } : { tool_calls: [reply] };
    const frame = {
      choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
    };
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', { headers: eventHeaders });
  });
  async function collect() {
    await flushMetrics();
    return batches;
  }
  t.after(async () => {
    try {
      await collect();
      assert.deepEqual(unexpected, []);
      assert.doesNotMatch(JSON.stringify(batches), /provider-synthetic-key|sdk-synthetic-key/);
    } finally {
      process.env = previous;
    }
  });
  return { requests, collect };
}

function checkParents(runs, name) {
  const root = runs[0];
  assert.equal(root.name, name);
  assert.equal(root.parent_run_id, undefined);
  assert.equal(new Set(runs.map((run) => run.id)).size, runs.length);
  for (const run of runs) {
    assert.equal(run.trace_id, root.id);
    if (run === root) continue;
    const parent = runs.find((candidate) => candidate.id === run.parent_run_id);
    assert.ok(parent, run.name);
    assert(run.dotted_order.startsWith(parent.dotted_order + '.'));
    assert(run.start_time >= parent.start_time);
    assert(run.end_time <= parent.end_time);
  }
}

test('并发试算与连接测试分别成树，工具回填仅在所属试算中出现', async (t) => {
  const { requests, collect } = offline(t, async (request) => {
    const text = request.messages.find((message) => message.role === 'user').content;
    if (text === prompt('model.test')) return 'OK';
    if (request.messages.at(-1).role === 'tool') return text + '完成';
    return tool('call-' + text, 'count_text', { text });
  });
  const [a, b, connection] = await Promise.all([
    runReadingRequest('试算甲', () => {}, signal()),
    runReadingRequest('试算乙', () => {}, signal()),
    testConnection({ configured: true, model: 'workflow-model' }),
  ]);
  assert.equal(a.text, '试算甲完成');
  assert.equal(b.text, '试算乙完成');
  assert.equal(connection.model, 'workflow-model');
  const traces = await collect();
  assert.equal(requests.length, 5);
  assert.equal(traces.length, 3);
  const [connectionRun] = traces.find((batch) => batch[0].run_type === 'llm');
  assert.equal(connectionRun.extra.metadata.phase, 'model_test');
  assert.deepEqual(connectionRun.inputs.messages, [{ role: 'user', content: prompt('model.test') }]);
  const system = promptMetadata('model.trial_system');
  for (const text of ['试算甲', '试算乙']) {
    const runs = traces.find((batch) => batch[0].inputs.prompt === text);
    checkParents(runs, 'reading.trial');
    assert.deepEqual(
      runs.map((run) => run.run_type),
      ['chain', 'llm', 'tool', 'llm'],
    );
    const [root, first, count, last] = runs;
    for (const model of [first, last]) {
      assert.equal(model.extra.metadata.promptId, system.id);
      assert.equal(model.extra.metadata.promptVersion, system.version);
      assert.equal(model.extra.metadata.promptHash, system.sha256);
      assert.deepEqual(model.inputs.messages[0], { role: 'system', content: prompt(system.id) });
    }
    assert.equal(root.outputs.text, text + '完成');
    assert.equal(count.name, 'count_text');
    assert.deepEqual(count.inputs, { tool_call_id: 'call-' + text, arguments: { text } });
    assert.deepEqual(JSON.parse(count.outputs.content), { characters: 3 });
    assert.equal(count.outputs.isError, false);
    assert.equal(first.parent_run_id, root.id);
    assert.equal(last.parent_run_id, root.id);
    assert.equal(last.inputs.messages.at(-1).tool_call_id, 'call-' + text);
    assert.equal(last.inputs.messages.at(-1).content, count.outputs.content);
    assert(!JSON.stringify(runs).includes(text === '试算甲' ? '试算乙' : '试算甲'));
  }
});

test('网页导入只记录工具授权与返回统计，拒绝模型指定地址后沿用用户链接', async (t) => {
  let allowed = true;
  const { requests, collect } = offline(t, () =>
    tool('web-1', 'extract_web_article', allowed ? {} : { url: 'https://redirect.invalid/' }),
  );
  const reads = [];
  const url = 'https://user-site.invalid/UNSENT_LINK';
  const read = async (input) => {
    reads.push(input.href);
    return { text: 'UNSENT_ARTICLE', html: 'UNSENT_HTML', source: url };
  };
  assert.equal((await importArticle(url, read)).importMethod, 'agent');
  allowed = false;
  assert.equal((await importArticle(url, read)).importMethod, 'local');
  const traces = await collect();
  assert.equal(traces.length, 2);
  assert.deepEqual(reads, [url, url]);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(traces), /UNSENT_/);
  for (const runs of traces) {
    checkParents(runs, 'reading.web_import');
    assert.deepEqual(
      runs.map((run) => run.run_type),
      ['chain', 'llm', 'tool'],
    );
    const [root, , child] = runs;
    assert.equal(child.name, 'extract_web_article');
    assert.equal(child.inputs.tool_call_id, 'web-1');
    if (root.outputs.importMethod === 'agent') {
      assert.deepEqual(child.inputs.arguments, {});
      assert.equal(child.outputs.characters, 14);
    } else {
      assert.equal(child.inputs.arguments, null);
      assert.equal(child.outputs.rejected, true);
    }
  }
});

function draft(ref) {
  return {
    summary: [{ text: '摘要', refs: [ref] }],
    points: [{ title: '标题', text: '重点', kind: '方法', aliases: [], refs: [ref] }],
  };
}

test('章节按断点复用，仅追踪实际提取、一次修正和合并，未送出的原文不进追踪', async (t) => {
  let attempts = 0;
  const { requests, collect } = offline(t, (request) => {
    const { spans } = JSON.parse(request.messages[1].content);
    if (spans && attempts++ === 0) return 'bad-json';
    return JSON.stringify(draft(2));
  });
  const checkpoint = { batches: [draft(1)], merges: {}, runs: [] };
  const result = await runChapter({
    title: '复用章节',
    signal: signal(),
    checkpoint,
    generate: streamModel,
    checkModel() {},
    persist() {},
    batches: [[{ id: 1, text: 'UNSENT_PRIOR_CHAPTER' }], [{ id: 2, text: '本次提取内容' }]],
  });
  assert.deepEqual(result, draft(2));
  assert.equal(requests.length, 3);
  const [runs] = await collect();
  checkParents(runs, 'reading.chapter');
  assert.doesNotMatch(JSON.stringify(runs), /UNSENT_PRIOR_CHAPTER/);
  assert.equal(runs[0].inputs.reused, 1);
  const steps = runs.slice(1).filter((run) => run.run_type === 'chain');
  assert.deepEqual(
    steps.map((run) => run.name),
    ['reading.chapter.extract', 'reading.chapter.extract', 'reading.chapter.merge'],
  );
  assert.deepEqual(
    steps.map((run) => run.inputs.retry),
    [false, true, false],
  );
  const models = runs.filter((run) => run.run_type === 'llm');
  assert.deepEqual(
    models.map((run) => run.parent_run_id),
    steps.map((step) => step.id),
  );
  assert.deepEqual(
    models.map((run) => run.inputs.messages),
    requests.map((request) => request.messages),
  );
});

test('冻结范围分段和归纳共用归档根节点，证据全文与任务标识不进入投影', async (t) => {
  const { requests, collect } = offline(t, (request) =>
    request.messages[0].content === prompt('archive.segment')
      ? '分段结果'
      : '{"title":"观点","markdown":"正文"}',
  );
  const snapshot = {
    sessionId: 'UNSENT_SESSION',
    document: 'UNSENT_DOCUMENT',
    through: 'approved',
    approvedAt: '2026-12-09T00:00:00.000Z',
    anchor: { text: '锚点' },
    turns: [
      {
        id: 'approved',
        question: '问题',
        reply: '答'.repeat(26000),
        sources: [{ title: '来源', text: 'UNSENT_SOURCE' }],
      },
    ],
  };
  const result = await distillViewpoint(snapshot);
  assert.equal(result.markdown, '正文');
  assert.equal(requests.length, 3);
  const [runs] = await collect();
  checkParents(runs, 'reading.archive');
  assert.doesNotMatch(JSON.stringify(runs), /UNSENT_/);
  const steps = runs.slice(1).filter((run) => run.run_type === 'chain');
  assert.deepEqual(
    steps.map((run) => run.name),
    ['reading.archive.segment', 'reading.archive.segment', 'reading.archive.distill'],
  );
  const models = runs.filter((run) => run.run_type === 'llm');
  assert.deepEqual(
    models.map((run) => run.parent_run_id),
    steps.map((step) => step.id),
  );
  assert.equal(models.at(-1).inputs.messages[1].content, '分段结果\n\n分段结果');
});

test('试算中途取消保留部分输出，根节点与模型都是取消状态且无二次生成', async (t) => {
  const controller = new AbortController();
  const { requests, collect } = offline(
    t,
    (_request, abort) =>
      new Response(
        new ReadableStream({
          start(stream) {
            abort.addEventListener('abort', () => stream.error(abort.reason), { once: true });
            stream.enqueue(
              new TextEncoder().encode('data: {"choices":[{"delta":{"content":"已收到"}}]}\n\n'),
            );
          },
        }),
        { headers: eventHeaders },
      ),
  );
  await assert.rejects(
    runReadingRequest('停止试算', () => controller.abort(), controller.signal),
    { name: 'AbortError' },
  );
  const [runs] = await collect();
  checkParents(runs, 'reading.trial');
  assert.equal(requests.length, 1);
  assert.deepEqual(
    runs.map((run) => run.status),
    ['cancelled', 'cancelled'],
  );
  assert.match(JSON.stringify(runs[1].outputs), /已收到/);
});

test('讨论中的归档提议作为原模型步骤的子工具，不另开归档工作流或自动批准', async (t) => {
  const { requests, collect } = offline(t, () => tool('proposal-1', 'offer_archive', {}));
  const root = await mkdtemp(join(tmpdir(), 'reading-proposal-trace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const telemetry = createDiscussionTelemetry(join(root, 'traces.jsonl'));
  const tracing = telemetry.start(false);
  const result = await tracing.stage('reading.model', { phase: 'archive_suggestion' }, (span, observe) =>
    suggestArchive(
      { title: '资料', question: '提问', reply: '回答' },
      signal(),
      (result) => recordModelResult(span, result),
      observe,
    ),
  );
  await tracing.end('complete');
  assert.equal(result, true);
  assert.equal(requests.length, 1);
  const traces = await collect();
  assert.equal(traces.length, 1);
  const [runs] = traces;
  checkParents(runs, 'reading.discussion.ask');
  assert.deepEqual(
    runs.map((run) => run.name),
    ['reading.discussion.ask', 'reading.model', 'offer_archive'],
  );
  const [, model, proposal] = runs;
  assert.equal(model.extra.metadata.phase, 'archive_suggestion');
  assert.equal(proposal.parent_run_id, model.id);
  assert.deepEqual(proposal.inputs, { tool_call_id: 'proposal-1', arguments: {} });
  assert.deepEqual(proposal.outputs, { suggested: true, isError: false });
});

test('拒绝未知工具，名称固定且不会将越权参数作为已执行参数；断流仅记录失败标记', async (t) => {
  const { requests, collect } = offline(t, (request) => {
    if (request.messages.at(-1).role === 'tool') {
      return new Response('data: {"choices":[{"delta":{"content":"不完整"}}]}\n\n', {
        headers: eventHeaders,
      });
    }
    return tool('bad-call', 'unknown_dynamic_name', { unsupported: true });
  });
  await assert.rejects(
    runReadingRequest('断流试算', () => {}, signal()),
    /提前断开/,
  );
  const [runs] = await collect();
  checkParents(runs, 'reading.trial');
  assert.equal(requests.length, 2);
  assert.deepEqual(
    runs.map((run) => run.name),
    ['reading.trial', 'reading.model', 'reading.tool.rejected', 'reading.model'],
  );
  const [root, , rejected, last] = runs;
  assert.deepEqual(rejected.inputs, { tool_call_id: 'bad-call', arguments: null });
  assert.equal(rejected.outputs.isError, true);
  assert.equal(last.error, 'failed');
  assert.equal(root.error, 'failed');
  assert.doesNotMatch(JSON.stringify(runs), /提前断开/);
  assert.match(JSON.stringify(last.outputs), /不完整/);
});

test('教学 3 · 试用只向模型声明两个计数工具，词语计数的调用 ID 贯穿回填与追踪', async (t) => {
  const args = { text: '读书，读书，再读书', term: '读书' };
  const { requests, collect } = offline(t, (request) =>
    request.tool_choice === 'auto' ? tool('match-1', 'count_occurrences', args) : '共 3 次。',
  );
  const updates = [];
  const result = await runReadingRequest(
    '「读书，读书，再读书」里「读书」出现几次？',
    (event) => updates.push(event),
    signal(),
  );
  const [runs] = await collect();
  assert.equal(result.text, '共 3 次。');
  assert.deepEqual(
    requests.map((request) => request.tool_choice),
    ['auto', 'none'],
  );
  assert.deepEqual(
    requests[0].tools.map((entry) => entry.function.name),
    ['count_text', 'count_occurrences'],
  );
  const definition = requests[0].tools[1].function;
  assert.equal(definition.description, prompt('tools.count_occurrences'));
  assert.equal(definition.parameters.additionalProperties, false);
  assert.deepEqual(definition.parameters.required, ['text', 'term']);
  assert.equal(definition.parameters.properties.term.minLength, 1);
  assert.equal(updates[0].label, '词语计数');
  assert.equal(updates[1].content, '{"occurrences":3}');
  assert.deepEqual(requests[1].messages.at(-1), {
    role: 'tool',
    tool_call_id: 'match-1',
    content: updates[1].content,
  });
  checkParents(runs, 'reading.trial');
  assert.deepEqual(
    runs.map((run) => run.name),
    ['reading.trial', 'reading.model', 'count_occurrences', 'reading.model'],
  );
  assert.deepEqual(runs[2].inputs, { tool_call_id: 'match-1', arguments: args });
  assert.deepEqual(runs[2].outputs, { content: updates[1].content, isError: false });
});

for (const mode of ['off', 'metrics', 'full']) {
  test('第 11 课 · RAG 图、引用与真实 SDK 序列化 ' + mode, async (t) => {
    const { runRagGraph } = await import('../src/main/ai/rag/graph.ts');
    const { generateAnswer } = await import('../src/main/ai/rag/answer.ts');
    const { toDocuments } = await import('../src/main/ai/rag/documents.ts');
    const { splitDocuments } = await import('../src/main/ai/rag/split.ts');
    const { requests, collect } = offline(t, () => '模拟答案。[1]');
    process.env.READING_LANGSMITH_MODE = mode;
    const question = '模拟问题';
    const text = '本轮唯一证据';
    const hits = splitDocuments(toDocuments({ kind: 'txt', source: 'demo.md', title: '内部标题', text }));
    const result = await runRagGraph(
      question,
      { retrieve: async () => hits, generate: generateAnswer },
      signal(),
    );
    const batches = await collect();
    assert.equal(result.status, 'answered');
    assert.equal(requests.length, 1);
    if (mode === 'off') return assert.deepEqual(batches, []);
    assert.equal(batches.length, 1);
    const [runs] = batches;
    checkParents(runs, 'reading.rag');
    assert.deepEqual(
      runs.map((r) => r.name),
      [
        'reading.rag',
        'reading.rag.retrieve',
        'reading.rag.assess',
        'reading.rag.generate',
        'reading.model',
        'reading.rag.verify',
      ],
    );
    const [root, retrieved, assessed, generated, model, verified] = runs;
    assert.equal(model.parent_run_id, generated.id);
    assert.doesNotMatch(JSON.stringify(batches), /内部标题|model\.invalid/);
    if (mode === 'metrics') {
      assert.doesNotMatch(JSON.stringify(batches), /模拟问题|模拟答案|本轮唯一证据|demo\.md/);
      assert.equal(model.extra.metadata.inputTokens, 12);
      return;
    }
    assert.equal(root.inputs.question, question);
    assert.equal(retrieved.run_type, 'retriever');
    assert.equal(retrieved.outputs.documents[0].page_content, text);
    assert.equal(retrieved.outputs.documents[0].metadata.number, 1);
    assert.equal(assessed.outputs.next, 'generate');
    assert.deepEqual(model.inputs.messages, requests[0].messages);
    assert.equal(model.inputs.messages[0].content, prompt('rag.answer'));
    assert.equal(JSON.parse(model.inputs.messages[1].content).sources[0].text, text);
    assert.equal(verified.outputs.status, 'answered');
    assert.equal(root.outputs.answer, result.answer);
  });
}
