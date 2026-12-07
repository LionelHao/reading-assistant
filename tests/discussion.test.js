import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';
import { streamModel } from '../src/main/llm.ts';

test('重新打开讨论保留已落盘的片段，并标记上次中断', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reader-discussions-'));
  try {
    const store = createDiscussionStore(root);
    const session = await store.create('fixture', { text: '选区', page: 2, scroll: 0 });
    await store.update(session.id, data => data.turns.push({
      id: 'partial', question: '原问题', reply: '已收到的文字', state: 'streaming', sources: [],
    }));
    const discussions = createDiscussions({ store });
    const restored = await discussions.get(session.id);
    assert.equal(restored.anchor.page, 2);
    assert.equal(restored.turns[0].reply, '已收到的文字');
    assert.equal(restored.turns[0].state, 'interrupted');
    assert.equal((await store.read(session.id)).turns[0].state, 'interrupted');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('多轮聊天不会把空的工具调用数组发给模型', async t => {
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-test';
  t.after(() => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
  });
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { messages } = JSON.parse(request.body);
    assert.equal(messages[0].role, 'system');
    assert.equal(messages[2].role, 'assistant');
    assert.equal(messages[2].content, '上一次答复');
    assert.equal('tool_calls' in messages[2], false);
    const result = JSON.stringify({ choices: [{ delta: { content: '后续答复' }, finish_reason: 'stop' }] });
    return new Response('data: ' + result + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const response = streamModel({
    messages: [
      { role: 'system', content: '围绕原文讨论。' },
      { role: 'user', content: '原问题' },
      { role: 'assistant', content: [{ type: 'text', text: '上一次答复' }], stopReason: 'stop' },
      { role: 'user', content: '后续问题' },
    ],
    tools: [],
    toolChoice: 'none',
    signal: new AbortController().signal,
  });
  assert.equal((await response.result()).content[0].text, '后续答复');
});

test('核查事实会查两个可用资料库，明确限定篇内仍然只读当前原文', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-fact-check-'));
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-test';
  t.after(() => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
  });

  const scopes = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { messages, tool_choice: choice } = JSON.parse(request.body);
    const last = messages.at(-1);
    const expected = last.role === 'tool' || last.content.includes('只根据本篇') ? 'none' : 'forced';
    assert.equal(typeof choice === 'object' ? 'forced' : choice, expected);
    const delta = expected === 'forced'
      ? { tool_calls: [{ index: 0, id: 'search-1', function: {
        name: 'search_reading_library',
        arguments: '{"query":"甲公司 收购","source":"shelf","subjects":["甲公司"],"claimTerms":["收购"]}',
      } }] }
      : { content: '可核对的证据不足。' };
    const result = JSON.stringify({ choices: [{ delta, finish_reason: expected === 'forced' ? 'tool_calls' : 'stop' }] });
    return new Response('data: ' + result + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });

  try {
    const store = createDiscussionStore(root);
    const session = await store.create('fixture', { text: '一项需要核查的说法。', page: null, scroll: 0 });
    const library = { text: async () => ({
      item: { id: 'fixture', title: '示例原文' },
      body: { text: '一项需要核查的说法。' },
    }) };
    const shelf = { search: async (_query, options) => {
      if (options.only) return [];
      scopes.push('shelf');
      return [{ kind: 'library', document: 'other-doc', title: '甲公司的技术部署', text: '与需核查的事实无关。' }];
    } };
    const projects = { search: async () => {
      scopes.push('projects');
      return { hits: [] };
    } };
    const discussions = createDiscussions({ library, store, shelf, projects });
    const signal = new AbortController().signal;
    const checked = await discussions.ask(session.id, '核查下有这个事实吗？', null, () => {}, signal);
    assert.deepEqual(scopes.sort(), ['projects', 'shelf']);
    assert.deepEqual(checked.turns[0].lookups, [
      { query: '甲公司 收购', shelfMatches: 1, projectMatches: 0, subjectMatches: 0 },
    ]);
    assert.equal(checked.turns[0].sources.length, 1);
    const localOnly = await discussions.ask(session.id, '只根据本篇原文核实这句话。', null, () => {}, signal);
    assert.equal(scopes.length, 2);
    assert.equal(localOnly.turns[1].lookups, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
