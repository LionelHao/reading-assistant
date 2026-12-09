import assert from 'node:assert/strict';
import test from 'node:test';
import { distillViewpoint, suggestArchive } from '../src/main/archive-agent.js';
import { importArticle } from '../src/main/web-import.js';
import { runChapter } from '../src/main/ai/graphs/chapter.ts';
import { prompt } from '../src/main/ai/prompts/index.ts';

function mockService(t, handle) {
  for (const [key, value] of Object.entries({
    DEEPSEEK_API_KEY: 'mock-key',
    DEEPSEEK_BASE_URL: 'https://model.invalid',
    READING_LANGSMITH_MODE: 'off',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const request = JSON.parse(body);
    requests.push({ url: String(url), ...request });
    const reply = handle(request);
    if (reply instanceof Response) return reply;
    const delta =
      typeof reply === 'string'
        ? { content: reply }
        : { tool_calls: [{ index: 0, id: 'call', function: reply }] };
    const frame = { choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] };
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  return requests;
}

const snapshot = {
  sessionId: 'discussion',
  document: 'book',
  through: 'first',
  approvedAt: '2026-12-08T18:00:00.000Z',
  anchor: { text: '原文', page: 3 },
  turns: [
    {
      id: 'first',
      question: '授权问题',
      reply: '授权回答',
      sources: [{ title: '摘录', page: 3, text: '不应发送未用的全文' }],
    },
  ],
};

test('归档拒绝缺少批准和越过截止轮次的快照，正常快照不带未用证据', async (t) => {
  const requests = mockService(t, () => JSON.stringify({ title: '  观点  ', markdown: '  正文  ' }));
  await assert.rejects(distillViewpoint({ ...snapshot, approvedAt: undefined }), /授权/);
  await assert.rejects(
    distillViewpoint({ ...snapshot, turns: [...snapshot.turns, { ...snapshot.turns[0], id: 'later' }] }),
    /授权范围/,
  );
  assert.equal(requests.length, 0);
  assert.deepEqual(await distillViewpoint(snapshot), { title: '观点', markdown: '正文' });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.deepEqual(request.tools, []);
  assert.equal(request.tool_choice, 'none');
  assert.equal(request.messages[0].content, prompt('archive.distill'));
  assert.deepEqual(JSON.parse(request.messages[1].content).turns, [
    {
      question: '授权问题',
      reply: '授权回答',
      evidence: [{ title: '摘录', page: 3 }],
    },
  ]);
});

test('长归档先分段再提炼，格式错误不触发隐式重发', async (t) => {
  let valid = true;
  const requests = mockService(t, (request) =>
    request.messages[0].content === prompt('archive.segment')
      ? '整理结果'
      : valid
        ? '{"title":"观点","markdown":"结论"}'
        : '{"title":"缺少内容"}',
  );
  const input = { ...snapshot, turns: [{ ...snapshot.turns[0], reply: '一'.repeat(42_000) }] };
  assert.equal((await distillViewpoint(input)).markdown, '结论');
  assert.equal(requests.length, 4);
  for (const request of requests.slice(0, 3)) {
    assert.equal(request.messages[0].content, prompt('archive.segment'));
    assert.ok(request.messages[1].content.length <= 20_000);
  }
  assert.equal(requests[3].messages[1].content, '整理结果\n\n整理结果\n\n整理结果');
  valid = false;
  await assert.rejects(distillViewpoint(snapshot), /不完整/);
  assert.equal(requests.length, 5);
});

test('只接受无参数归档提议，工具无法替用户批准', async (t) => {
  let args = '{"approved":true}';
  const requests = mockService(t, () => ({ name: 'offer_archive', arguments: args }));
  const input = { title: '书', question: '问题', reply: '回答' };
  const { signal } = new AbortController();
  assert.equal(await suggestArchive(input, signal), null);
  args = '{}';
  assert.equal(await suggestArchive(input, signal), true);
  assert.equal(requests.length, 2);
  assert.deepEqual(
    requests[0].tools.map((item) => item.function.name),
    ['offer_archive'],
  );
});

test('网页导入始终读取用户确认的公开地址，模型指定的其他地址被拒绝并允许本地降级', async (t) => {
  let reply = { name: 'extract_web_article', arguments: '{"url":"https://untrusted.invalid"}' };
  const requests = mockService(t, () => reply);
  const link = 'https://verified.invalid/article';
  const reads = [];
  const read = async (url) => {
    reads.push(url.href);
    return { title: '本地读入' };
  };
  await assert.rejects(importArticle('http://127.0.0.1', read), /公开/);
  assert.equal(requests.length, 0);
  assert.equal((await importArticle(link, read)).importMethod, 'local');
  reply = { name: 'extract_web_article', arguments: '{}' };
  assert.equal((await importArticle(link, read)).importMethod, 'agent');
  reply = new Response('unavailable', { status: 503 });
  assert.equal((await importArticle(link, read)).importMethod, 'local');
  assert.deepEqual(reads, [link, link, link]);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.url, 'https://model.invalid/chat/completions');
    assert.deepEqual(
      request.tools.map((item) => item.function.name),
      ['extract_web_article'],
    );
    assert.equal(JSON.stringify(request).includes(link), false);
  }
});

function draft(ref) {
  return {
    summary: [{ text: '概括', refs: [ref] }],
    points: [{ title: '术语', text: '说明', kind: '概念', aliases: [], refs: [ref] }],
  };
}

test('章节图跨多层归并复用旧键，只对缺失节点生成，归并引用限制在该组内', async () => {
  const batches = Array.from({ length: 18 }, (_, index) => [
    { id: index + 1, page: index + 1, text: '正文' },
  ]);
  const checkpoint = {
    batches: batches.map(([span]) => draft(span.id)),
    merges: { '0:0': draft(1) },
    runs: [],
  };
  const requests = [];
  let saves = 0;
  const options = {
    title: '已有断点',
    signal: new AbortController().signal,
    batches,
    checkpoint,
    checkModel() {},
    persist() {
      saves++;
    },
    generate(request) {
      requests.push(request);
      const group = JSON.parse(request.messages[1].content).items;
      // 第一个待合并组只允许 5–8，1 虽然存在于本章也不能作为该组出处。
      const ref = requests.length === 1 ? 1 : group[0].summary[0].refs[0];
      return {
        result: async () => ({
          stopReason: 'stop',
          content: [{ type: 'text', text: JSON.stringify(draft(ref)) }],
        }),
      };
    },
  };
  const result = await runChapter(options);
  assert.deepEqual(result, draft(1));
  assert.ok(requests.every((request) => request.phase === 'chapter_merge'));
  assert.equal(requests.length, 7);
  assert.deepEqual(Object.keys(checkpoint.merges), ['0:0', '0:4', '0:8', '0:12', '0:16', '1:0', '2:0']);
  assert.ok(checkpoint.runs[0].invalid);
  assert.ok(checkpoint.runs[1].retry);
  assert.equal(
    requests[1].messages[0].content,
    requests[0].messages[0].content + '\n' + prompt('chapter.retry'),
  );
  assert.ok(saves > requests.length);
  assert.deepEqual(await runChapter(options), result);
  assert.equal(requests.length, 7);
});
