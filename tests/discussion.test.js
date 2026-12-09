import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionTelemetry } from '../src/main/discussion-telemetry.ts';
import { streamModel } from '../src/main/llm.ts';
import { citationNumbers } from '../src/shared/citations.js';

test('原文引用识别半角、全角和中文括号，重复编号只保留一次', () => {
  assert.deepEqual([...citationNumbers('原文 [1]、［２］、【3】。再次引用［1］。')], [1, 2, 3]);
});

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

test('跨章问答绑定当前 PDF，分项返回不同页的证据，选区限定不检索', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-book-discussion-'));
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-test';
  t.after(async () => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
    await rm(root, { recursive: true, force: true });
  });
  const queries = [{ query: '定义', sectionHint: '1.1' }, { query: '推导', sectionHint: '附录A' }, { query: '缺项' }];
  const bookRequests = [];
  const store = createDiscussionStore(root);
  const shelf = {
    search: async () => assert.fail('跨章或明确限定选区时无额外的普通检索'),
    bookHeadings: () => ['1.1 定义', '附录A'],
    searchBook: async (document, requested) => {
      bookRequests.push({ document, requested });
      return requested.map(({ query }, index) => ({ query, sources: index < 2 ? [{
        document, kind: 'library', page: index + 1, title: '示例', text: '这段文字在两页重复出现。',
        sourceStart: 0, sourceEnd: 12,
      }] : [] }));
    },
  };
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { messages, tools, tool_choice: choice } = JSON.parse(request.body);
    const last = messages.at(-1);
    let delta;
    let finish = 'stop';
    const input = JSON.parse(last.content);
    if (input.groups) {
      assert.equal(choice, 'none');
      assert.deepEqual(tools, []);
      assert.deepEqual(input.groups.map(group => group.sources), [[1], [2], []]);
      assert.match(input.groups[2].note, /未找到/u);
      assert.deepEqual(input.evidence.map(source => [source.number, source.page]), [[1, 1], [2, 2]]);
      delta = { content: '正文 [1]，附录 [2]。' };
    } else {
      if (input.question.startsWith('只看选区')) {
        assert.equal(choice, 'none');
        assert.deepEqual(tools, []);
        assert.equal(input.surroundingText, '');
        assert.deepEqual(input.evidence.map(source => source.text), ['所选文字']);
        delta = { content: '所选文字 [1]。' };
      } else {
        assert.equal(choice.function.name, 'search_current_book');
        delta = { tool_calls: [{ index: 0, id: 'chapter-tool', function: {
          name: 'search_current_book', arguments: JSON.stringify({ queries }),
        } }] };
        finish = 'tool_calls';
      }
    }
    const result = JSON.stringify({ choices: [{ delta, finish_reason: finish }] });
    return new Response('data: ' + result + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });

  const library = {
    text: async id => ({ item: { id, title: '示例', kind: 'pdf' },
      body: { pages: ['第一章在这里。', '附录在这里。'] } }),
  };
  const discussions = createDiscussions({ library, store, shelf });
  const signal = new AbortController().signal;
  const full = await discussions.create('book', { scope: 'document' });
  const answer = await discussions.ask(full.id, '请串联本书正文和附录，解释定义和推导。', null, () => {}, signal);
  assert.deepEqual(bookRequests, [{ document: 'book', requested: queries }]);
  assert.equal(answer.turns[0].state, 'complete');
  assert.deepEqual(answer.turns[0].sources.map(source => source.page), [1, 2]);
  const selected = await discussions.create('book', { page: 1, text: '所选文字' });
  const limited = await discussions.ask(selected.id, '只看选区，这句话是什么意思？', null, () => {}, signal);
  assert.equal(limited.turns[0].state, 'complete');
  assert.equal(bookRequests.length, 1);
});

test('整书问答显示提炼缺口，章节摘要进入上下文但引用仍指向原文', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-overview-'));
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-test';
  t.after(async () => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
    await rm(root, { recursive: true, force: true });
  });
  const first = { kind: 'library', document: 'book', title: '示例', page: 1, text: '第一章原文。' };
  const coverage = [];
  const chapterStudy = {
    overview(id, pages, augmented) {
      assert.equal(id, 'book');
      assert.equal(pages[0], first.text);
      coverage.push(augmented);
      return [
        { title: '第一章', ready: augmented, sources: [first], summary: augmented ? ['已提炼的一条摘要。'] : [] },
        { title: '第二章', ready: false, sources: [], summary: [] },
      ];
    },
  };
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { messages, tools, tool_choice: choice } = JSON.parse(request.body);
    const input = JSON.parse(messages.at(-1).content);
    assert.deepEqual(tools, []);
    assert.equal(choice, 'none');
    assert.deepEqual(input.evidence.map(source => [source.page, source.text]), [[1, first.text]]);
    assert.deepEqual(input.chapterContext[0].sources, [1]);
    assert.deepEqual(input.chapterContext[0].summary, coverage.at(-1) ? ['已提炼的一条摘要。'] : undefined);
    const chunk = { choices: [{ delta: { content: '第一章有原文 [1]。第二章缺少已提炼内容。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 200, completion_tokens: 25 } };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const store = createDiscussionStore(root);
  const library = { text: async id => ({ item: { id, kind: 'pdf', title: '示例' }, body: { pages: [first.text] } }) };
  for (const useChapterNotes of [true, false]) {
    const discussions = createDiscussions({ library, shelf: {}, store, chapterStudy, useChapterNotes });
    const session = await store.create('book', { scope: 'document', text: '' });
    const response = await discussions.ask(session.id, '解释全书的主线。', null, () => {}, new AbortController().signal);
    const turn = response.turns[0];
    assert.equal(turn.state, 'complete');
    assert.deepEqual(turn.chapterCoverage.missing, useChapterNotes ? ['第二章'] : ['第一章', '第二章']);
    assert.equal(turn.modelRuns.length, 1);
    assert.equal(turn.modelRuns[0].usage.input, 200);
  }
});

test('整份 PDF 的定位题走一次原文回答，模型上下文无目录和摘要', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-locate-'));
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-test';
  t.after(async () => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
    await rm(root, { recursive: true, force: true });
  });
  const questions = ['这本书全书的首次出版年份是哪一年？', '全书在哪一页总结了出版信息？'];
  const original = '版权页：2018 年首次出版。';
  const shelf = {
    searchBook: async (id, queries, _signal, { notes }) => {
      assert.equal(id, 'book');
      assert.equal(queries.length, 1);
      assert.ok(questions.includes(queries[0].query));
      assert.equal(typeof notes, 'function');
      return [{ confident: true, sources: [{ kind: 'library', document: id, title: '示例', page: 2, text: original }] }];
    },
  };
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { messages, tools, tool_choice: choice } = JSON.parse(request.body);
    const input = JSON.parse(messages.at(-1).content);
    assert.equal(choice, 'none');
    assert.deepEqual(tools, []);
    assert.equal(input.bookHeadings, undefined);
    assert.equal(input.chapterContext, undefined);
    assert.equal(input.surroundingText, '');
    assert.deepEqual(input.evidence.map(source => source.text), [original]);
    const chunk = { choices: [{ delta: { content: '第 2 页 [1]。' }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const store = createDiscussionStore(root);
  const library = { text: async id => ({ item: { id, kind: 'pdf', title: '示例' }, body: { pages: ['封面', original] } }) };
  const chapterStudy = {
    ready: () => assert.fail('高置信原文定位不读摘要'),
    overview: () => assert.fail('提到全书的单条事实不进入整书概览'),
  };
  const discussions = createDiscussions({ library, shelf, store, chapterStudy });
  for (const question of questions) {
    const session = await store.create('book', { scope: 'document', text: '' });
    const result = await discussions.ask(session.id, question, null, () => {}, new AbortController().signal);
    assert.equal(result.turns[0].state, 'complete');
    assert.equal(result.turns[0].modelRuns.length, 1);
  }
});

test('明确要求对照两处原文时分别取证，只在漏引时补答对应一侧', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-cross-compare-'));
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-test';
  t.after(async () => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
    await rm(root, { recursive: true, force: true });
  });
  const comparisons = [
    {
      question: '请跨章对照单层网络难以划分异或这两类输出，与神经网络为何加入非线性激活函数，各引用一处。',
      excerpts: ['单层感知机不能用直线分开异或门的两类输出。', '神经网络采用非线性激活函数。'],
      queries: [{ query: '单层网络难以划分异或这两类输出' }, { query: '神经网络为何加入非线性激活函数' }],
    },
    {
      question: '教材中的 Momentum 与 AdaGrad 各自改变了更新过程的哪一部分？给出两处原文。',
      excerpts: ['Momentum 按速度更新参数。', 'AdaGrad 调整每个元素的学习率。'],
      queries: ['Momentum', 'AdaGrad'].map(subject => ({ query: `${subject} 改变了更新过程的哪一部分`, sectionHint: subject })),
    },
  ];
  let current;
  const library = { text: async id => ({ item: { id, kind: 'pdf', title: '示例' }, body: { pages: current.excerpts } }) };
  const shelf = {
    searchBook: async (id, requested) => {
      assert.deepEqual(requested, current.queries);
      return requested.map(({ query }, index) => ({
        query, sources: [{ kind: 'library', document: id, title: '示例', page: index + 1, text: current.excerpts[index] }],
      }));
    },
  };
  let requests = 0;
  let omitFirst = false;
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    requests += 1;
    const { messages, tools } = JSON.parse(request.body);
    assert.deepEqual(tools, []);
    const input = JSON.parse(messages.at(-1).content);
    const repairing = input.groups.length === 1;
    assert.deepEqual(input.evidence.map(source => source.number), repairing ? [1] : [1, 2]);
    assert.deepEqual(input.groups.map(group => group.query), (repairing ? current.queries.slice(0, 1) : current.queries).map(group => group.query));
    const [left, right] = current.excerpts;
    const content = repairing ? `${left} [1]。` : omitFirst ? `${right}［２］。` : `${left}［１］。${right}［２］。`;
    const chunk = { choices: [{ delta: { content }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const store = createDiscussionStore(root);
  const discussions = createDiscussions({ library, shelf, store });
  for (current of comparisons) {
    for (omitFirst of [false, true]) {
      requests = 0;
      const session = await store.create('book', { scope: 'document', text: '' });
      const result = await discussions.ask(session.id, current.question, null, () => {}, new AbortController().signal);
      const turn = result.turns[0];
      assert.equal(turn.state, 'complete');
      assert.deepEqual(citationNumbers(turn.reply), new Set([1, 2]));
      assert.equal(requests, omitFirst ? 2 : 1);
    }
  }
});

test('弱命中的改述题用教材术语补检，已引用原文的短答保留一次模型请求', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-paraphrase-'));
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-test';
  t.after(async () => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
    await rm(root, { recursive: true, force: true });
  });
  const question = '怎么用一张真假表挑出大于 15 的数？';
  const pages = ['将计算步骤表示为计算图。', '使用布尔索引 X[X>15]。'];
  const capturedRequests = [];
  const rawArgs = JSON.stringify({ queries: ['布尔索引 X[X>15]'] });
  const library = { text: async id => ({ item: { id, kind: 'pdf', title: '示例' }, body: { pages } }) };
  let mode;
  let requests;
  const source = page => ({ kind: 'library', document: 'book', title: '示例', page, text: pages[page - 1] });
  const shelf = { searchBook: async (_id, queries) => {
    assert.equal(queries.length, 1);
    const [{ query, sectionHint }] = queries;
    assert.equal(sectionHint, undefined);
    return [{ query, confident: false, sources: [source(query !== question || mode === 'enough' ? 2 : 1)] }];
  } };
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    requests++;
    if (mode === 'missing') capturedRequests.push(request.body);
    const { messages, tools, tool_choice: choice } = JSON.parse(request.body);
    const input = JSON.parse(messages.at(-1).content);
    let frames;
    if (requests === 2) {
      assert.equal(choice.function.name, 'rewrite_book_queries');
      assert.equal(tools.length, 1);
      frames = [
        { delta: { tool_calls: [{ index: 0, id: 'rewrite', function: {
          name: 'rewrite_book_queries', arguments: rawArgs.slice(0, 14),
        } }] } },
        { delta: { tool_calls: [{ index: 0, function: { arguments: rawArgs.slice(14) } }] }, finish_reason: 'tool_calls' },
      ];
    } else {
      assert.equal(choice, 'none');
      const found = requests === 3 || mode === 'enough';
      assert.deepEqual(input.evidence.map(item => item.page), [found ? 2 : 1]);
      const content = found ? `使用布尔索引 X[X>15] [${requests === 3 ? 2 : 1}]。` : '片段没有提到这个表达式 [1]。';
      frames = [
        { delta: { content: content.slice(0, 7) } },
        { delta: { content: content.slice(7) }, finish_reason: 'stop' },
      ];
    }
    const usage = { prompt_tokens: 120, completion_tokens: 32, prompt_cache_hit_tokens: 8 };
    return new Response(frames.map(choice => 'data: ' + JSON.stringify({ choices: [choice], usage }) + '\n\n').join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const store = createDiscussionStore(root);
  const traceFile = join(root, 'telemetry', 'discussion-traces.jsonl');
  const telemetry = createDiscussionTelemetry(traceFile);
  const discussion = createDiscussions({ library, shelf, store, telemetry });
  assert.equal(await telemetry.isContentEnabled(), false);
  for (const [index, run] of ['enough', 'missing', 'enough'].entries()) {
    mode = run;
    if (index > 0) {
      await telemetry.setContentEnabled(index === 1);
      assert.equal(await createDiscussionTelemetry(traceFile).isContentEnabled(), index === 1);
    }
    requests = 0;
    const session = await store.create('book', { scope: 'document', text: '' });
    const result = await discussion.ask(session.id, question, null, () => {}, new AbortController().signal);
    const turn = result.turns[0];
    assert.equal(turn.state, 'complete');
    assert.match(turn.reply, /使用布尔索引/u);
    assert.doesNotMatch(turn.reply, /没有提到/u);
    assert.equal(requests, mode === 'missing' ? 3 : 1);
  }
  const serialized = await readFile(traceFile, 'utf8');
  assert.deepEqual(await telemetry.read(), ['', serialized]);
  const [defaultOff, supplemented, direct] = serialized.trim().split('\n').map(line => JSON.parse(line));
  assert.notEqual(supplemented.traceId, direct.traceId);
  const [rootSpan, ...children] = supplemented.spans;
  assert.equal(rootSpan.name, 'reading.discussion.ask');
  assert.equal(rootSpan.attributes.outcome, 'complete');
  assert.ok(children.every(span => span.parentSpanId === rootSpan.spanId));
  assert.equal(rootSpan.events.find(event => event.name === 'reading.route').attributes.route, 'book_direct');
  assert.equal(rootSpan.events.find(event => event.name === 'reading.supplement_result').attributes.hadNewEvidence, true);
  assert.equal(rootSpan.events.find(event => event.name === 'reading.citations').attributes.resolvedCount, 1);
  assert.equal(children.filter(span => span.name === 'reading.retrieval').length, 2);
  assert.deepEqual(children.filter(span => span.name === 'reading.model').map(({ attributes }) => [
    attributes.phase, attributes.inputTokens, attributes.outputTokens, attributes.cacheReadTokens,
  ]), [['answer', 120, 32, 8], ['query_rewrite', 120, 32, 8], ['after_supplement', 120, 32, 8]]);
  assert.ok(!direct.spans[0].events.some(event => event.name === 'reading.supplement'));
  for (const privateValue of [question, ...pages, '布尔索引 X[X>15]', 'offline-test']) {
    assert.ok(!serialized.includes(privateValue));
  }
  for (const record of [defaultOff, direct]) {
    const model = record.spans.find(span => span.name === 'reading.model');
    assert.equal(model.hasContent, undefined);
    assert.equal(await telemetry.readModelContent(record.traceId, model.spanId), null);
  }
  const reopened = createDiscussionTelemetry(traceFile);
  assert.equal(await reopened.isContentEnabled(), false);
  const models = children.filter(span => span.name === 'reading.model');
  assert.ok(models.every(span => span.hasContent === true));
  const exchanges = await Promise.all(models.map(model => reopened.readModelContent(supplemented.traceId, model.spanId)));
  assert.deepEqual(exchanges.map(exchange => exchange.requestBody), capturedRequests);
  assert.deepEqual(exchanges.map(exchange => exchange.response.text), [
    '片段没有提到这个表达式 [1]。', '', '使用布尔索引 X[X>15] [2]。',
  ]);
  assert.deepEqual(exchanges[1].response.tools, [
    { index: 0, id: 'rewrite', name: 'rewrite_book_queries', argumentsJson: rawArgs },
  ]);
  const contentPath = join(root, 'telemetry', 'model-content', supplemented.traceId + '.json');
  assert.equal((await stat(contentPath)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(contentPath, 'utf8'), /offline-test|Authorization/iu);
  await assert.rejects(telemetry.readModelContent('../config', models[0].spanId), /编号/u);
});

test('从实际引用或明确书名切换资料，追问沿用目标并可回到原选区', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-focus-'));
  const oldKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'offline-test';
  t.after(async () => {
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = oldKey;
    await rm(root, { recursive: true, force: true });
  });
  const items = [
    { id: 'origin', title: '动手做AI+Agent', kind: 'pdf' },
    { id: 'gpt', title: 'GPT图解：大模型是怎样构建的', kind: 'pdf' },
    { id: 'third', title: '另一份案例', kind: 'txt' },
  ];
  const source = (id, page) => ({ kind: 'library', document: id,
    title: items.find(item => item.id === id).title, page, text: id + '的原文' });
  const library = { list: async () => ({ items }), text: async () =>
    ({ item: items[0], body: { pages: ['原选区'] } }) };
  const shelf = {
    search: async (_query, { only }) => [source(only, 3)],
    searchBook: async (id, [{ query }]) => [{ query, sources: [source(id, 9)] }],
  };
  const store = createDiscussionStore(root);
  const discussions = createDiscussions({ library, shelf, store });
  const signal = new AbortController().signal;
  let payload;
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { messages, tools } = JSON.parse(request.body);
    assert.deepEqual(tools, []);
    payload = JSON.parse(messages.at(-1).content);
    const chunk = { choices: [{ delta: { content: '原文见 [1]。' }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  for (const anchor of [{ text: '原选区', page: 1 }, { scope: 'document', text: '' }]) {
    const session = await store.create('origin', anchor);
    const ask = question => discussions.ask(session.id, question, null, () => {}, signal);
    await store.update(session.id, data => data.turns.push({ state: 'complete', question: '其他书籍怎么介绍？',
      reply: '参考这些原文 [1][2]。', sources: ['origin', 'gpt', 'third'].map((id, i) => ({ ...source(id, 1), number: i + 1 })) }));
    for (const question of ['这一本书里面介绍了哪些具体的模型？', '在刚才参考的另一本书里面，那本书里面介绍了哪些具体的模型？',
      '《GPT图解：大模型是怎样构建的》这本书介绍了哪些具体的模型？', '它如何解释模型的结构？']) {
      const saved = await ask(question);
      const turn = saved.turns.at(-1);
      assert.equal(turn.state, 'complete', turn.error);
      assert.equal(saved.document, 'origin');
      assert.deepEqual(turn.focusDocuments, ['gpt']);
      assert.deepEqual(new Set(turn.sources.map(s => s.document)), new Set(['gpt']));
      assert.deepEqual(payload.requestedDocuments, [items[1].title]);
      assert.equal(payload.surroundingText, '');
      assert.equal(payload.selection, '');
    }
    await ask('比较《GPT图解：大模型是怎样构建的》和《另一份案例》的原文。');
    assert.deepEqual(new Set(payload.evidence.map(s => s.title)), new Set(items.slice(1).map(item => item.title)));
    const clarify = await ask('那本书是怎么介绍的？');
    assert.match(clarify.turns.at(-1).reply, /想查哪一本/u);
    const short = await ask('《GPT图解》介绍了哪些模型？');
    assert.deepEqual(short.turns.at(-1).focusDocuments, ['gpt']);
    const missing = await ask('《架上没有的标题》这本书介绍了哪些模型？');
    assert.match(missing.turns.at(-1).reply, /没有匹配到/u);
    if (anchor.text) {
      const saved = await ask('只看选区，《GPT图解：大模型是怎样构建的》在这段话中是什么意思？');
      assert.equal(saved.turns.at(-1).state, 'complete');
      assert.deepEqual(payload.evidence.map(s => s.text), ['原选区']);
      assert.equal(payload.requestedDocuments, undefined);
    }
  }
});
