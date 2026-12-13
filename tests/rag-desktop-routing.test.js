import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { flushMetrics } from '../src/main/ai/observability/metrics.ts';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussionTelemetry } from '../src/main/discussion-telemetry.ts';
import { createLibrary } from '../src/main/library.js';
import { createPortableRag } from '../src/main/portable-rag.js';
import { createShelfSearch } from '../src/main/shelf-search.js';

const question = '去搜索一下书架里，你有没有介绍过强化学习的相关书籍？';
const passage = '智能体通过交互更新策略。';
const books = {
  origin: ['入门笔记', passage + 'ORIGIN_NEIGHBOR。强化学习通过反复试验改进策略。'],
  policy: ['策略入门', 'POLICY_EVIDENCE。强化学习用回报评估策略。'],
  explore: ['探索指南', 'EXPLORE_EVIDENCE。强化学习需要平衡探索与利用。'],
  semantic: ['远行札记', 'DENSE_EVIDENCE。延迟奖赏与交互决策。'],
  hidden: ['隐藏资料', 'CATALOG_PRIVATE。强化学习、强化学习、强化学习。'],
};
const vector = [1, ...Array(1023).fill(0)];
const stages = ['embedding', 'bm25', 'vector', 'fusion', 'rerank', 'selection'];

async function discussion(
  t,
  {
    offline = false,
    rerankFailure = false,
    projectAccess = 'none',
    plannerScope,
    previousTurn = false,
    sharedOrigin = true,
    longBooks = false,
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'reading-desktop-routing-'));
  const previous = process.env;
  process.env = {
    READING_LANGSMITH_MODE: 'full',
    LANGSMITH_API_KEY: 'synthetic-trace-secret',
    LANGSMITH_PROJECT: 'desktop-routing-test',
    DEEPSEEK_API_KEY: 'synthetic-model-secret',
    DEEPSEEK_MODEL: 'synthetic-chat',
    DEEPSEEK_BASE_URL: 'https://model.invalid/v1',
  };
  const requests = [],
    batches = [],
    scored = [],
    unexpected = [];
  const library = createLibrary(join(root, 'library'));
  const shelf = createShelfSearch(join(root, 'shelf.sqlite3'), library, {
    reranker: async (query, passages, signal) => {
      signal.throwIfAborted();
      scored.push({ query, passages });
      if (rerankFailure) throw new Error('PRIVATE_RERANK_FAILURE');
      return passages.map((text) => (text.includes('DENSE_EVIDENCE') ? 9 : 1));
    },
  });
  t.after(async () => {
    shelf.close();
    await shelf.whenIdle();
    await flushMetrics();
    process.env = previous;
    await rm(root, { recursive: true, force: true });
    assert.deepEqual(unexpected, []);
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    switch (String(url)) {
      case 'http://127.0.0.1:11434/api/tags':
        return offline
          ? new Response(null, { status: 503 })
          : Response.json({ models: [{ name: 'bge-m3:latest', digest: 'synthetic' }] });
      case 'http://127.0.0.1:11434/api/embed':
        if (offline) unexpected.push('offline embedding');
        return Response.json({ embeddings: JSON.parse(init.body).input.map(() => vector) });
      case 'https://api.smith.langchain.com/runs/batch':
        batches.push(JSON.parse(Buffer.from(init.body).toString('utf8')).post);
        return new Response('{}');
      case 'https://model.invalid/v1/chat/completions': {
        const request = JSON.parse(init.body);
        requests.push(request);
        const delta = { content: '请参见原文 [1]。' };
        const payload = {
          choices: [{ delta, finish_reason: 'stop' }],
          usage: { prompt_tokens: 9, completion_tokens: 4 },
        };
        return new Response('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      default:
        unexpected.push('unknown endpoint');
        throw new Error('Unexpected request');
    }
  });

  const items = {};
  for (const [key, [title, text]] of Object.entries(books)) {
    const file = join(root, title + '.txt');
    const body = longBooks
      ? Array.from({ length: 96 }, (_, index) => text + '第' + index + '段。').join('\n')
      : text;
    await writeFile(file, body);
    items[key] = (await library.addFile(file)).item;
  }
  await shelf.refresh();
  await shelf.whenIdle();
  const status = shelf.status();
  if (longBooks) assert.ok(status.total > 15);
  else assert.equal(status.total, Object.keys(books).length);
  assert.equal(status.indexed, offline ? 0 : status.total);
  const telemetry = createDiscussionTelemetry(join(root, 'discussion.jsonl'));
  const note = {
    kind: 'project',
    title: '试验记录',
    text: 'NOTE_EVIDENCE。强化学习的试验。',
    path: '30-Knowledge/强化学习记录.md',
    url:
      'https://github.com/LionelHao/dev-brain/blob/' +
      'a'.repeat(40) +
      '/30-Knowledge/强化学习记录.md#L12-L14',
    locator: 'L12-L14',
  };
  const projects = {
    async snapshotVersion() {
      if (projectAccess !== 'snapshot') unexpected.push('project snapshot');
      return 'synthetic-version';
    },
    async exportSnapshot() {
      return { rows: [note] };
    },
    async search() {
      if (projectAccess !== 'search') unexpected.push('project search');
      return { hits: [note] };
    },
  };
  const portable = createPortableRag(library, projects);
  // Catalog exclusions apply only when the discussion originated in that catalog.
  portable.setCatalog([
    ...(sharedOrigin ? [items.origin] : []),
    items.policy,
    items.explore,
    ...(longBooks ? [] : [items.semantic]),
  ]);
  const store = createDiscussionStore(join(root, 'sessions'));
  const api = createDiscussions({
    library,
    shelf,
    projects,
    portable,
    ...(plannerScope && {
      planIntent: async () => ({
        scope: plannerScope,
        queries: [{ aspect: '试验笔记', localQuery: '强化学习' }],
      }),
    }),
    telemetry,
    store,
  });

  async function ask(input, anchor = { scope: 'document' }) {
    const session = await api.create(items.origin.id, anchor);
    if (previousTurn) {
      await store.update(session.id, (saved) => {
        saved.turns.push({
          id: 'old',
          state: 'complete',
          question: 'PRIVATE_OLD_QUESTION',
          reply: 'PRIVATE_OLD_ANSWER',
          sources: [],
          focusDocuments: [items.policy.id],
        });
      });
    }
    const saved = await api.ask(session.id, input, null, () => {}, AbortSignal.timeout(5000));
    const turn = saved.turns.at(-1);
    assert.equal(turn.state, 'complete', turn.error);
    await flushMetrics();
    assert.equal(requests.length, 1);
    assert.equal(batches.length, 1);
    const [runs] = batches;
    const [request] = requests;
    const root = runs[0];
    const byId = new Map(runs.map((run) => [run.id, run]));
    assert.equal(root.name, 'reading.discussion.ask');
    assert.equal(root.inputs.question, input);
    assert.equal(root.outputs.reply, turn.reply);
    assert.ok(runs.every((run) => run.trace_id === root.id));
    const graph = runs.find((run) => run.name === 'reading.graph.route');
    const llm = runs.find((run) => run.run_type === 'llm');
    assert.equal(byId.get(llm.parent_run_id).name, 'reading.graph.answer');
    assert.deepEqual(llm.inputs, request);
    assert.equal(llm.outputs.choices[0].message.content, turn.reply);
    const context = JSON.parse(request.messages.at(-1).content);
    assert.equal(context.question, input);
    assert.ok(context.evidence.length > 0);
    assert.deepEqual(
      context.evidence.map((e) => [e.number, e.title, e.text]),
      turn.sources.map((s) => [s.number, s.title, s.text]),
    );
    assert.equal(context.evidence[0].number, 1);
    assert.doesNotMatch(
      JSON.stringify({ runs, scored, request }),
      /PRIVATE_OLD_|PRIVATE_RERANK_FAILURE|synthetic-(model|trace)-secret/,
    );
    if (sharedOrigin) assert.doesNotMatch(JSON.stringify({ runs, scored, request }), /CATALOG_PRIVATE/);
    const retrievals = runs.filter((run) => run.run_type === 'retriever');
    assert.ok(retrievals.length);
    for (const retrieval of retrievals) {
      assert.equal(
        byId.get(retrieval.parent_run_id).name,
        'reading.graph.' + (graph.outputs.route === 'portable' ? 'portable' : 'desktop'),
      );
    }
    return { runs, request, turn, context, route: graph.outputs.route, retrievals, scored };
  }
  return { ask, items };
}

function pipeline({ runs }, retrieval) {
  const children = runs.filter((run) => run.parent_run_id === retrieval.id);
  assert.deepEqual(
    children.map((run) => run.name),
    stages.map((step) => 'reading.retrieval.' + step),
  );
  return Object.fromEntries(children.map((child) => [child.name.split('.').at(-1), child.outputs]));
}

test('桌面原问直接检索可见书架，融合、精排和最终引用属于同一轮', async (t) => {
  const { ask } = await discussion(t);
  const result = await ask(question);
  const { retrievals, context, route, request, scored, turn } = result;
  assert.equal(route, 'hybrid_shelf');
  assert.deepEqual(request.tools, []);
  assert.equal(retrievals.length, 1);
  const [retrieval] = retrievals;
  const { embedding, bm25, vector, fusion, rerank, selection } = pipeline(result, retrieval);
  assert.equal(embedding.vectorCount, 1);
  assert.ok(bm25.candidates.length > 0);
  assert.equal(vector.candidates.length, 4);
  const joint = fusion.candidates.find((hit) => hit.lexicalRank && hit.vectorRank);
  assert.ok(joint);
  assert.equal(joint.score, 1 / (34 + joint.lexicalRank) + 1 / (34 + joint.vectorRank));
  assert.equal(scored.length, 1);
  assert.equal(rerank.candidates[0].score, 9);
  assert.equal(rerank.candidates[0].id, selection.decisions.find((d) => d.rank === 1).id);
  assert.match(retrieval.outputs.documents[0].page_content, /DENSE_EVIDENCE/);
  assert.match(context.evidence[0].text, /DENSE_EVIDENCE/);
  assert.ok(context.evidence.length <= 7);
  assert.equal(new Set(turn.sources.map((s) => s.document)).size, 4);
});

test('多书竞争时全书架最多取七条，每本最多三条，模型只收到入选原文', async (t) => {
  const { ask } = await discussion(t, { longBooks: true });
  const result = await ask(question);
  const [retrieval] = result.retrievals;
  const { selection } = pipeline(result, retrieval);
  const counts = new Map();
  for (const { document } of result.turn.sources) counts.set(document, (counts.get(document) ?? 0) + 1);
  assert.equal(counts.size, 3);
  assert.equal(Math.max(...counts.values()), 3);
  assert.equal(result.context.evidence.length, 7);
  assert.deepEqual(
    result.context.evidence.map((e) => e.text),
    retrieval.outputs.documents.map((d) => d.page_content),
  );
  assert.ok(selection.decisions.some((row) => row.reason === 'document_cap'));
  assert.equal(selection.decisions.filter((row) => row.reason === 'selected').length, 7);
});

for (const [label, input, route, expected] of [
  ['当前文档', '只根据本文介绍强化学习', 'current_document', ['origin']],
  ['指定书籍', '《策略入门》怎样介绍强化学习？', 'named_books', ['policy']],
  ['跨书对比', '比较《策略入门》和《探索指南》对强化学习的描述', 'named_books', ['policy', 'explore']],
  ['排除当前资料', '只在书架其他书中查找强化学习', 'hybrid_shelf', ['policy', 'explore', 'semantic']],
]) {
  test('桌面检索范围限制在召回前生效 · ' + label, async (t) => {
    const { ask, items } = await discussion(t);
    const result = await ask(input);
    assert.equal(result.route, route);
    const allowed = new Set(expected.map((key) => items[key].id));
    assert.deepEqual(new Set(result.turn.sources.map((s) => s.document)), allowed);
    const visible = result.retrievals.flatMap((r) => r.outputs.documents);
    assert.deepEqual(new Set(visible.map((doc) => doc.metadata.document)), allowed);
    for (const retrieval of result.retrievals) {
      const { vector } = pipeline(result, retrieval);
      assert.equal(vector.candidates.length, route === 'named_books' ? 1 : expected.length);
    }
    for (const key of Object.keys(books).filter((key) => !expected.includes(key))) {
      const marker = books[key][1].match(/[A-Z_]{5,}/u)[0];
      assert.ok(!JSON.stringify([result.runs, result.scored]).includes(marker), key);
    }
  });
}

test('仅选区走跨端路径，模型和追踪没有相邻原文、排名子步骤或旧历史', async (t) => {
  const { ask } = await discussion(t, { previousTurn: true });
  const result = await ask('只解释这段选中的原文', { text: passage, sourceSuffix: 'ORIGIN_NEIGHBOR' });
  assert.equal(result.route, 'portable');
  assert.deepEqual(
    result.context.evidence.map((e) => e.text),
    [passage],
  );
  assert.equal(result.request.messages.length, 2);
  assert.equal(result.scored.length, 0);
  assert.ok(!result.runs.some((r) => r.name.startsWith('reading.retrieval.')));
  assert.doesNotMatch(
    JSON.stringify(result.runs),
    /ORIGIN_NEIGHBOR|POLICY_EVIDENCE|EXPLORE_EVIDENCE|DENSE_EVIDENCE/,
  );
});

test('目录外的本地资料发起讨论时，不误套用手机共享目录的范围', async (t) => {
  const { ask, items } = await discussion(t, { sharedOrigin: false });
  const result = await ask(question);
  assert.equal(result.route, 'hybrid_shelf');
  assert.deepEqual(
    new Set(result.turn.sources.map((source) => source.document)),
    new Set(Object.values(items).map((item) => item.id)),
  );
  assert.equal(pipeline(result, result.retrievals[0]).vector.candidates.length, 5);
});

test('只查知识库命中项目目录外的笔记，保留固定提交，不调用书架和手机快照', async (t) => {
  const { ask } = await discussion(t, { projectAccess: 'search', previousTurn: true });
  const result = await ask('只查知识库，找以前的强化学习笔记', { text: passage });
  assert.equal(result.route, 'knowledge_base');
  assert.equal(result.turn.sources[0].path, '30-Knowledge/强化学习记录.md');
  assert.match(result.turn.sources[0].url, /\/blob\/[a-f0-9]{40}\/.+#L12-L14$/u);
  assert.deepEqual(
    result.turn.sources.map((source) => source.kind),
    ['project'],
  );
  assert.equal(result.scored.length, 0);
  assert.ok(!result.runs.some((run) => run.name.startsWith('reading.retrieval.')));
  assert.doesNotMatch(
    JSON.stringify(result.runs),
    /ORIGIN_NEIGHBOR|POLICY_EVIDENCE|EXPLORE_EVIDENCE|DENSE_EVIDENCE/,
  );
});

test('查我的资料同时从可见书架和完整知识库取证', async (t) => {
  const { ask } = await discussion(t, { projectAccess: 'search', plannerScope: 'current' });
  const result = await ask('查一下我的资料，有没有强化学习的笔记和读物？');
  assert.equal(result.route, 'hybrid_shelf');
  assert.deepEqual(
    result.retrievals.map((r) => r.extra.metadata.scope),
    ['shelf', 'projects'],
  );
  assert.ok(result.turn.sources.some((s) => s.path?.startsWith('30-Knowledge/')));
  assert.ok(result.turn.sources.some((s) => s.kind === 'library'));
});

test('同时限定书架和项目时，书架使用混合检索，项目独立取证', async (t) => {
  const { ask } = await discussion(t, { projectAccess: 'search', previousTurn: true });
  const result = await ask('只查书架和项目笔记中的强化学习');
  assert.equal(result.route, 'hybrid_shelf');
  assert.deepEqual(result.request.tools, []);
  assert.equal(result.retrievals.length, 2);
  const shelf = result.retrievals.find((run) => run.extra.metadata.scope === 'shelf');
  const projects = result.retrievals.find((run) => run.extra.metadata.scope === 'projects');
  assert.equal(pipeline(result, shelf).vector.candidates.length, 4);
  assert.match(projects.outputs.documents[0].page_content, /NOTE_EVIDENCE/);
  assert.deepEqual(
    new Set(result.turn.sources.map((source) => source.kind)),
    new Set(['library', 'project']),
  );
});

test('本机向量服务离线时全书架仍能通过关键词返回原文', async (t) => {
  const { ask } = await discussion(t, { offline: true });
  const result = await ask(question);
  assert.equal(result.route, 'hybrid_shelf');
  const { embedding, bm25, vector, fusion } = pipeline(result, result.retrievals[0]);
  assert.equal(embedding.retrievalState, 'offline');
  assert.equal(vector.retrievalState, 'skipped');
  assert.ok(bm25.candidates.length);
  assert.deepEqual(
    fusion.candidates.map((c) => c.id),
    bm25.candidates.map((c) => c.id),
  );
  assert.match(JSON.stringify(result.context.evidence), /强化学习/);
  assert.doesNotMatch(JSON.stringify(result.context.evidence), /DENSE_EVIDENCE/);
});

test('精排不可用时保留原融合结果，仍只进行一次回答', async (t) => {
  const { ask } = await discussion(t, { rerankFailure: true });
  const result = await ask(question);
  assert.equal(result.route, 'hybrid_shelf');
  const { fusion, rerank, selection } = pipeline(result, result.retrievals[0]);
  assert.equal(rerank.retrievalState, 'fallback');
  const ranked = selection.decisions.filter((d) => d.reason === 'selected').sort((a, b) => a.rank - b.rank);
  assert.deepEqual(
    ranked.map((d) => d.id),
    fusion.candidates.map((c) => c.id),
  );
  assert.equal(result.scored.length, 1);
});
