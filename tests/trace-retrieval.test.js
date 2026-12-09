import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareDesktop } from '../src/main/ai/graphs/context.ts';
import { executeTools } from '../src/main/ai/graphs/tools.ts';
import { routeQuestion } from '../src/main/ai/graphs/routing.ts';
import { flushMetrics } from '../src/main/ai/observability/metrics.ts';
import {
  currentDocument,
  namedBook,
  portableContext,
  searchBook,
} from '../src/main/ai/retrievers/reading.ts';
import { createDiscussionTelemetry } from '../src/main/discussion-telemetry.ts';
import { bookSearchTool, searchTool } from '../src/main/tools.ts';

const source = {
  kind: 'library',
  document: 'book-id',
  title: '示例',
  page: 2,
  text: '可引用的原文',
  sourceStart: 6,
  sourceEnd: 12,
  sourcePrefix: 'LOCAL_ONLY_before',
  sourceSuffix: 'LOCAL_ONLY_after',
  url: 'file:///LOCAL_ONLY_resource',
  path: '/Users/LOCAL_ONLY/notes',
  privateField: 'LOCAL_ONLY_private',
};

async function fixture(t, mode = 'full') {
  const dir = await mkdtemp(join(tmpdir(), 'reading-trace-retrieval-'));
  const original = process.env;
  process.env = { ...original, LANGSMITH_API_KEY: 'mock-retrieval-key', READING_LANGSMITH_MODE: mode };
  const batches = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    batches.push(JSON.parse(Buffer.from(init.body).toString('utf8')).post);
    return new Response('{}');
  });
  t.after(async () => {
    await flushMetrics();
    process.env = original;
    await rm(dir, { recursive: true, force: true });
  });
  const telemetry = createDiscussionTelemetry(join(dir, 'discussion.jsonl'));
  const tracing = telemetry.start(false);
  const run = {
    tracing,
    signal: new AbortController().signal,
    item: { id: 'origin', title: '本书', kind: 'pdf' },
    turn: { question: '全书概览', reply: '', sources: [] },
    anchor: { scope: 'document', text: 'LOCAL_ONLY_anchor' },
    history: [],
    library: {},
    body: { pages: ['LOCAL_ONLY_page'] },
    useChapterNotes: false,
    progress() {},
    async publish() {},
  };
  async function finish(outcome = 'complete') {
    await tracing.end(outcome);
    await flushMetrics();
    assert.equal(batches.length, 1);
    assert.doesNotMatch(JSON.stringify(batches), /LOCAL_ONLY/);
    assert.doesNotMatch(JSON.stringify(await telemetry.read()), /LOCAL_ONLY|可引用的原文|全书概览/);
    return batches[0];
  }
  return { run, finish };
}

test('grouped and whole-book retrieval retain empty groups and project only retrieved passages', async (t) => {
  const { run, finish } = await fixture(t);
  const queries = [{ query: '关键字', sectionHint: '第一章' }, { query: '无结果' }];
  const groups = [
    { query: '关键字', confident: false, suggestedChapter: 3, sources: [source], extra: 'LOCAL_ONLY_group' },
    { query: '无结果', sources: [] },
  ];
  run.shelf = { searchBook: async () => groups };
  assert.deepEqual(await searchBook(run, queries, 'supplement'), groups);
  run.chapterStudy = {
    overview: () => [
      { title: '第一章', page: 2, ready: true, summary: ['LOCAL_ONLY_summary'], sources: [source] },
      { title: '第二章', page: 7, ready: false, summary: [], sources: [] },
    ],
  };
  assert.equal((await routeQuestion(run)).wholeBook, true);
  const [, grouped, overview] = await finish();
  assert.equal(grouped.run_type, 'retriever');
  assert.deepEqual(grouped.inputs, { query: '关键字\n无结果', queries });
  assert.deepEqual(grouped.outputs.groups, [
    { query: '关键字', confident: false, suggestedChapter: 3, documentCount: 1 },
    { query: '无结果', documentCount: 0 },
  ]);
  assert.deepEqual(grouped.outputs.documents, [
    {
      type: 'Document',
      page_content: source.text,
      metadata: {
        kind: 'library',
        title: '示例',
        document: 'book-id',
        page: 2,
        sourceStart: 6,
        sourceEnd: 12,
      },
    },
  ]);
  assert.deepEqual(overview.inputs, { query: run.turn.question, overview: true });
  assert.deepEqual(overview.outputs.documents, grouped.outputs.documents);
  assert.deepEqual(
    overview.outputs.groups.map((g) => g.documentCount),
    [1, 0],
  );
});

test('named-book, contents, empty and portable searches trace their own actual queries and results', async (t) => {
  const { run, finish } = await fixture(t);
  run.turn.question = '《示例》有哪些章节';
  run.shelf = {
    search: async (_query, options) => (options.only === 'origin' ? [] : [source]),
    searchBook: async (_id, queries) => [
      { query: queries[0].query, sources: [{ ...source, text: '目录证据' }] },
    ],
  };
  const hits = await namedBook(run, { title: '示例', id: 'book-id', kind: 'pdf' });
  assert.deepEqual(
    hits.map((h) => h.text),
    [source.text, '目录证据'],
  );
  assert.deepEqual(await currentDocument(run), []);
  run.portable = {
    prepare: async () => ({
      messages: [{ role: 'user', content: 'LOCAL_ONLY_message' }],
      sources: [{ ...source, number: 1 }],
    }),
  };
  await portableContext(run, 'selection', false);
  assert.equal(run.turn.sources[0].sourcePrefix, source.sourcePrefix);
  const [, body, contents, empty, portable] = await finish();
  assert.equal(body.inputs.query, '有哪些章节');
  assert.equal(contents.inputs.query, '目录 有哪些章节');
  assert.deepEqual(
    body.outputs.documents.map((d) => d.page_content),
    [source.text],
  );
  assert.deepEqual(
    contents.outputs.documents.map((d) => d.page_content),
    ['目录证据'],
  );
  assert.deepEqual(empty.outputs.documents, []);
  assert.equal(portable.inputs.query, run.turn.question);
  assert.equal(portable.outputs.documents[0].metadata.number, 1);
});

test('a cross-chapter route records the actual heading lookup exactly once', async (t) => {
  const { run, finish } = await fixture(t);
  run.turn.question = '请跨章串联本书的概念';
  let calls = 0;
  run.shelf = {
    bookHeadings(id, query) {
      calls++;
      assert.equal(id, run.item.id);
      assert.equal(query, run.turn.question);
      return ['第三章 > 概念', '第四章 > 例子'];
    },
  };
  const route = await routeQuestion(run);
  assert.equal(route.route, 'book_tool');
  const { request } = await prepareDesktop(run, route);
  assert.equal(calls, 1);
  const [, headings] = await finish();
  assert.deepEqual(headings.inputs, { query: run.turn.question, headings: true });
  assert.deepEqual(
    headings.outputs.documents.map((doc) => doc.page_content),
    JSON.parse(request.messages.at(-1).content).bookHeadings,
  );
});

test('failed searches preserve the failure for the caller and only a fixed status on the wire', async (t) => {
  const { run, finish } = await fixture(t);
  const error = new Error('LOCAL_ONLY_failure');
  run.shelf = {
    search: async () => {
      throw error;
    },
  };
  await assert.rejects(currentDocument(run), (thrown) => thrown === error);
  const [, retrieval] = await finish('failed');
  assert.equal(retrieval.inputs.query, run.turn.question);
  assert.deepEqual(retrieval.outputs, {});
  assert.equal(retrieval.error, 'failed');
});

const prepared = { request: { messages: [], promptId: 'discussion.system' }, history: [], input: {} };
function toolCall(id, args, name = searchTool.name) {
  return { type: 'toolCall', name, id, argumentsJson: JSON.stringify(args) };
}

test('tool spans contain actual parallel retrievers and rejected calls do not create searches', async (t) => {
  const { run, finish } = await fixture(t);
  run.shelf = { search: async () => [source] };
  run.projects = {
    search: async () => ({
      hits: [
        {
          ...source,
          kind: 'project',
          path: '10-Projects/demo/plan.md',
          locator: 'L2-L4',
          text: '项目原文',
        },
      ],
    }),
  };
  const args = { source: 'all', query: '联合检索' };
  const content = [
    toolCall('ok', args),
    toolCall('unknown', {}, 'LOCAL_ONLY_tool'),
    toolCall('bad', {}),
    toolCall('over', args),
  ];
  const response = await run.tracing.stage('reading.graph', { node: 'tools' }, async () =>
    executeTools(run, { tools: [searchTool] }, prepared, {
      role: 'assistant',
      content,
      stopReason: 'toolUse',
    }),
  );
  assert.deepEqual(
    response.messages.slice(1).map((m) => m.isError),
    [false, true, true, true],
  );
  const runs = await finish();
  const graph = runs.find((r) => r.name === 'reading.graph.tools');
  const tools = runs.filter((r) => r.run_type === 'tool');
  assert.equal(tools.length, 4);
  assert.ok(tools.every((tool) => tool.parent_run_id === graph.id));
  assert.deepEqual(tools[0].inputs, { tool_call_id: 'ok', arguments: args });
  assert.equal(tools[1].name, 'reading.tool.rejected');
  assert.deepEqual(
    tools.map((tool) => tool.outputs.isError),
    [false, true, true, true],
  );
  assert.equal(tools[0].outputs.result.evidence.length, 2);
  const retrievers = runs.filter((r) => r.run_type === 'retriever');
  assert.equal(retrievers.length, 2);
  assert.ok(retrievers.every((r) => r.parent_run_id === tools[0].id && r.inputs.query === args.query));
  const project = retrievers.find((r) => r.extra.metadata.scope === 'projects');
  assert.equal(project.outputs.documents[0].metadata.path, '10-Projects/demo/plan.md');
  assert.equal(project.outputs.documents[0].metadata.locator, 'L2-L4');
});

test('current-book tool keeps evidence numbers at the tool boundary and metrics mode omits content', async (t) => {
  for (const mode of ['full', 'metrics']) {
    await t.test(mode, async (t) => {
      const { run, finish } = await fixture(t, mode);
      const args = { queries: [{ query: '跨章查找' }] };
      run.shelf = { searchBook: async () => [{ query: '跨章查找', sources: [source] }] };
      await run.tracing.stage('reading.graph', { node: 'tools' }, async () =>
        executeTools(run, { tools: [bookSearchTool] }, prepared, {
          role: 'assistant',
          content: [toolCall('book', args, bookSearchTool.name)],
          stopReason: 'toolUse',
        }),
      );
      const runs = await finish();
      const tool = runs.find((r) => r.name === bookSearchTool.name);
      const retrieval = runs.find((r) => r.run_type === 'retriever');
      assert.equal(retrieval.parent_run_id, tool.id);
      if (mode === 'full') {
        assert.deepEqual(tool.outputs.result.groups[0].sources, [1]);
        assert.equal(retrieval.outputs.documents[0].page_content, source.text);
      } else {
        for (const run of runs) {
          assert.deepEqual(run.inputs, {});
          assert.deepEqual(run.outputs, {});
        }
      }
    });
  }
});
