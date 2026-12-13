import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionTelemetry } from '../src/main/discussion-telemetry.ts';

function response(delta, finish_reason = 'stop') {
  const event = JSON.stringify({ choices: [{ delta, finish_reason }] });
  return new Response('data: ' + event + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}
const searchCalls = (count) =>
  response(
    {
      tool_calls: Array.from({ length: count }, (_, index) => ({
        index,
        id: 'lookup-' + index,
        function: {
          name: 'search_reading_library',
          arguments: JSON.stringify({ query: '目标' + index, source: 'shelf' }),
        },
      })),
    },
    'tool_calls',
  );

async function fixture(
  t,
  { pdf = false, service = {}, generate = () => response({ content: '已回答 [1]' }) } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'reading-discussion-check-'));
  const before = process.env;
  process.env = {
    ...before,
    READING_LANGSMITH_MODE: 'off',
    DEEPSEEK_API_KEY: 'offline-test',
    DEEPSEEK_BASE_URL: 'https://reading.invalid',
  };
  t.after(async () => {
    process.env = before;
    await rm(root, { recursive: true, force: true });
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://reading.invalid/chat/completions');
    const body = JSON.parse(init.body);
    requests.push(body);
    return generate(body, requests.length, init.signal);
  });
  const store = createDiscussionStore(root);
  const audit = join(root, 'telemetry', 'discussion-traces.jsonl');
  const anchor = pdf
    ? { scope: 'document', text: '', page: null }
    : { scope: 'selection', text: '目标段落', page: null };
  const { id } = await store.create('local', anchor);
  const sent = [],
    queued = [];
  const item = { id: 'local', title: '示例', kind: pdf ? 'pdf' : 'web' };
  const body = pdf ? { pages: ['第 1 页'] } : { text: '邻居，目标段落。' };
  const discussion = createDiscussions({
    store,
    telemetry: createDiscussionTelemetry(audit),
    library: { text: async () => ({ item, body }) },
    shelf: { search: async () => [] },
    sync: { enqueueDiscussion: (_session, turn) => queued.push(structuredClone(turn)) },
    ...service,
  });
  const ask = (text, retryOf, send = (update) => sent.push(structuredClone(update))) =>
    discussion.ask(id, text, retryOf, send, new AbortController().signal);
  return { requests, store, id, sent, queued, ask, discussion, audit };
}

test('限定本篇挡住外部关键词、历史和模型自行生成的工具请求', async (t) => {
  const seen = [];
  const forbidden = async () => {
    seen.push('external');
    throw new Error('越界');
  };
  const f = await fixture(t, {
    service: {
      shelf: {
        search: async (_q, options) => {
          seen.push(options.only);
          return [];
        },
      },
      projects: { search: forbidden },
      portable: { prepare: forbidden },
    },
    generate: () => searchCalls(1),
  });
  await f.store.update(f.id, (session) =>
    session.turns.push({
      id: 'old',
      question: '先前问题',
      reply: '旧知识库结果',
      state: 'complete',
      sources: [],
    }),
  );
  const result = await f.ask('仅依据当前文章，判断是否需要知识库支持');
  assert.equal(result.turns.at(-1).state, 'failed');
  assert.deepEqual(seen, ['local']);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].tools?.length ?? 0, 0);
  assert.doesNotMatch(JSON.stringify(f.requests[0].messages), /旧知识库结果|先前问题/);
});

test('工具检索上限为三，回填覆盖全部调用 ID，第二轮不再接受工具', async (t) => {
  const queries = [];
  const f = await fixture(t, {
    service: {
      shelf: {
        search: async (q, options) => {
          if (!options.only) queries.push(q);
          return [];
        },
      },
    },
    generate: (_body, index) => (index === 1 ? searchCalls(4) : response({ content: '结果' })),
  });
  const result = await f.ask('查一下其他资料');
  assert.equal(result.turns[0].state, 'complete');
  assert.deepEqual(queries, ['目标0', '目标1', '目标2']);
  assert.equal(f.requests.length, 2);
  const second = f.requests[1];
  assert.equal(second.tool_choice, 'none');
  assert.deepEqual(
    second.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id),
    ['lookup-0', 'lookup-1', 'lookup-2', 'lookup-3'],
  );
  assert.match(second.messages.at(-1).content, /最多处理三次/);
});

test('弱证据补检时取消不展示草稿，重试产生新轮次且原轮只入队一次', async (t) => {
  let f;
  const question = '在哪里说明这个概念？';
  const shelf = {
    bookHeadings: () => [],
    searchBook: async (_id, queries) =>
      queries.map(({ query }) => ({
        query,
        confident: false,
        sources: [{ kind: 'library', document: 'local', title: '示例', page: 1, text: '第 1 页' }],
      })),
  };
  f = await fixture(t, {
    pdf: true,
    service: { shelf },
    generate: (_body, index) => {
      if (index === 2) f.discussion.cancel(f.id);
      return response({ content: index === 1 ? '内部草稿，依据不足' : '依据见 [1]' });
    },
  });
  const first = (await f.ask(question)).turns[0];
  assert.equal(first.state, 'cancelled');
  assert.equal(first.reply, '');
  assert.equal(f.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(f.sent), /内部草稿/);
  const retried = await f.ask(question, first.id);
  assert.equal(retried.turns.length, 2);
  assert.equal(retried.turns[1].state, 'complete');
  assert.equal(retried.turns[1].retryOf, first.id);
  assert.notEqual(retried.turns[1].id, first.id);
  assert.deepEqual(
    f.queued.map((t) => t.state),
    ['cancelled', 'complete'],
  );
  assert.equal(f.requests.length, 3);
});

test('提议异常和窗口关闭都不会撤回已保存的答复，图节点可追溯', async (t) => {
  let offers = 0;
  const f = await fixture(t, {
    service: {
      suggestArchive: async () => {
        offers++;
        throw new Error('模拟提议失败');
      },
    },
  });
  const saved = await f.ask('只看选区解释');
  assert.equal(saved.turns[0].state, 'complete');
  assert.equal(offers, 1);
  await f.ask('只看选区继续', null, (update) => {
    if (update.turn?.state === 'complete') throw new Error('窗口已关闭');
  });
  assert.deepEqual(
    (await f.store.read(f.id)).turns.map((t) => t.state),
    ['complete', 'complete'],
  );
  assert.deepEqual(
    f.queued.map((t) => t.state),
    ['complete', 'complete'],
  );
  assert.equal(offers, 1);
  const record = JSON.parse((await readFile(f.audit, 'utf8')).split('\n')[0]);
  assert.deepEqual(
    record.spans.filter((s) => s.name === 'reading.graph').map((s) => s.attributes.node),
    ['route', 'desktop', 'answer', 'assess', 'finalize'],
  );
});

test('书架和项目限制双向隔离旧问答，日常追问仍可引用已完成历史', async (t) => {
  const f = await fixture(t, {
    service: { projects: { search: async () => ({ hits: [] }) } },
    generate: (_body, n) => (n === 1 ? searchCalls(1) : response({ content: '已完成轮次-' + n })),
  });
  await f.store.update(f.id, (session) =>
    session.turns.push({
      id: 'prior',
      state: 'complete',
      question: '旧项目问题',
      reply: '旧项目回答',
      sources: [],
    }),
  );
  for (const question of ['只查书架，查找目标材料', '只看项目笔记，查找目标材料']) {
    const start = f.requests.length;
    const result = await f.ask(question);
    assert.equal(result.turns.at(-1).state, 'complete');
    const requests = f.requests.slice(start);
    assert.equal(requests.length, question.includes('书架') ? 2 : 1);
    for (const request of requests) {
      assert.doesNotMatch(JSON.stringify(request.messages), /旧项目问题|旧项目回答|已完成轮次-/);
    }
  }
  assert.equal(f.requests.length, 3);
  const saved = await f.ask('还有什么细节？');
  assert.equal(saved.turns.length, 4);
  assert.match(JSON.stringify(f.requests.at(-1).messages), /已完成轮次-3/);
});
