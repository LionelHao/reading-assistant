import assert from 'node:assert/strict';
import test from 'node:test';
import {
  interpretQuestion,
  retrievalBounds,
  selectionIsLookupTopic,
} from '../src/main/ai/graphs/intent-policy.ts';
import { routeQuestion } from '../src/main/ai/graphs/routing.ts';
import { runIntentCase } from '../evals/intent-target.js';
import { noDiscussionTrace } from '../src/main/discussion-telemetry.ts';

function session(question, scope = 'current') {
  return {
    item: { id: 'doc', kind: 'txt' },
    turn: { question },
    anchor: { text: '智能体会调整计划。' },
    history: [],
    publicWeb: { enabled: async () => true },
    library: { list: async () => ({ items: [{ id: 'doc', kind: 'txt', title: '书' }] }) },
    tracing: noDiscussionTrace,
    signal: new AbortController().signal,
    progress() {},
    planIntent: async () => ({
      scope,
      queries: [{ aspect: '定义', localQuery: '自主性', webQuery: 'autonomy' }],
    }),
  };
}

test('否定限定词保留各个请求的范围，真正排除的来源仍不可访问', () => {
  for (const [question, scope] of [
    ['不要只查书架，也要查知识库里关于 Agent 的面试题。', 'all'],
    ['别仅检索我的知识库，还要查询书架。', 'all'],
    ['别只查这本书，去资料库里面帮我找类似的例子。', 'all'],
    ['到我的资料库中替我搜一下关于余热的笔记。', 'all'],
    ['请搜索一下书架里相关的书籍。', 'shelf'],
    ['不要查知识库，搜一下我的资料。', 'shelf'],
    ['先查我的资料，但别去书架里找。', 'projects'],
    ['只查书架，举例解释“不要只查书架，也要查知识库”。', 'shelf'],
    ['只根据划线内容，解释这几个概念。', 'selection'],
  ]) {
    assert.deepEqual(
      retrievalBounds(session(question)),
      { scope, locked: true, allowWeb: false, onlyWeb: false, omitHistory: true },
      question,
    );
  }
});

test('划线、画线和高亮可提供检索主题，明确排除或只提到标题时不采用', () => {
  for (const question of ['与划线内容有关', '跟画线的段落接近', '关于高亮的文字', '接近已选文字']) {
    assert.equal(selectionIsLookupTopic(question, 'projects'), true, question);
  }
  for (const question of ['不用参考划线内容', '找标题为“高亮的文字”的文档', '跳过画线部分']) {
    assert.equal(selectionIsLookupTopic(question, 'all'), false, question);
  }
});

test('选段和当前章节的限制优先于题库默认值、联网请求和扩大范围的模型计划', async () => {
  for (const [question, scope] of [
    ['只看这段内容找面试题。', 'selection'],
    ['只在这章里找面试题。', 'current'],
    ['只看已选文字，查面试题。', 'selection'],
    ['仅限当前选中的文本，找几道面试题。', 'selection'],
    ['只从此处原文查面试题，顺便查资料库。', 'selection'],
    ['请上网查热泵，但只看这段内容。', 'selection'],
    ['只上网查热泵，但这次只看已选文字。', 'selection'],
    ['只在这章里找面试题，再联网查询热泵的定义。', 'current'],
    ['只查我的资料，但仅限本章原文。', 'current'],
    ['只看本书回答，只查选区。', 'selection'],
  ]) {
    const run = session(question, 'all');
    run.library.list = () => assert.fail('不能打开其他资料目录');
    assert.deepEqual(
      retrievalBounds(run),
      { scope, locked: true, allowWeb: false, onlyWeb: false, omitHistory: true },
      question,
    );
    const plan = await interpretQuestion(run);
    assert.equal(plan.webIntent.kind, 'none', question);
    assert.equal(plan.retrievalPlan.queries[0].webQuery, undefined, question);
    const route = await routeQuestion({ ...run, ...plan });
    assert.equal(route.mode, scope, question);
    assert.equal(route.shelfScope, undefined, question);
    assert.equal(route.webQuery, undefined, question);
    assert.equal(route.restrictHistory, true, question);
  }
  const empty = session('只看已选文字，查面试题。', 'all');
  empty.anchor.text = '';
  assert.ok((await interpretQuestion(empty)).retrievalPlan.clarification);
  assert.equal(retrievalBounds(session('别只看这段内容，去资料库里找面试题。')).scope, 'all');
});

test('找已有面试题默认查两处，书名、来源、原文限制及非检索指令保持原范围', async () => {
  for (const [question, scope] of [
    ['找一下和智能体记忆相关的面试题。', 'all'],
    ['帮我找几道跟这段文字接近的面试题。', 'all'],
    ['只查书架，找智能体面试题。', 'shelf'],
    ['去知识库里找面试题。', 'projects'],
    ['在这本书中找自主性面试题。', 'current'],
    ['只看选区，找里面的面试题。', 'selection'],
    ['从《学习笔记》找几道面试题。', 'shelf'],
    ['把这段话改写成面试题。', 'current'],
    ['不要找面试题，帮我分析这段。', 'current'],
    ['解释“帮我找面试题”这句话。', 'current'],
  ]) {
    const run = session(question);
    const { retrievalPlan } = await interpretQuestion(run);
    assert.equal(retrievalPlan.scope, scope, question);
    assert.equal(retrievalPlan.queries[0].webQuery, undefined, question);
  }
});

test('单纯查网不能由模型扩大到个人收藏，明确的本地和公开混查保留两路', async () => {
  for (const [question, expected] of [
    ['上网搜索一下 DAU 的含义。', 'current'],
    ['上网查知识库的定义。', 'current'],
    ['去知识库里找智能体面试题，再上网查公开答案。', 'projects'],
    ['查一下我的资料，再上网查询热泵的效率。', 'all'],
    ['请你先查知识库，同时也去网上找热泵的定义。', 'projects'],
  ]) {
    const run = session(question, expected === 'all' ? 'current' : 'all');
    const plan = await interpretQuestion(run);
    assert.equal(plan.webIntent.kind, 'search', question);
    assert.equal(plan.retrievalPlan.scope, expected, question);
    const route = await routeQuestion({ ...run, ...plan });
    assert.equal(route.mode, expected, question);
    assert.equal(route.webQuery, 'autonomy', question);
    assert.equal(route.shelfScope?.includeProjects, expected === 'current' ? undefined : true, question);
  }
});

test('只有来源且没有可用指代时阻止模型猜测查询，普通追问和本轮给出的主题仍可检索', async (t) => {
  const saved = process.env;
  process.env = {
    ...saved,
    DEEPSEEK_BASE_URL: 'https://scope.invalid',
    DEEPSEEK_API_KEY: 'synthetic-only',
    READING_LANGSMITH_MODE: 'off',
  };
  t.after(() => {
    process.env = saved;
  });
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(String(url), 'https://scope.invalid/chat/completions');
    const content = JSON.stringify({
      scope: 'current',
      queries: [{ aspect: '局限', localQuery: '知识库 局限', webQuery: 'knowledge base constraints' }],
    });
    const response = { choices: [{ delta: { content }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(response) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const ask = (inputs) => runIntentCase(inputs, { signal: new AbortController().signal, beforeModel() {} });
  const history = [{ question: '之前的话题？', reply: '热泵。' }];
  for (const input of [
    { question: '只查知识库，它的限制有哪些？', history },
    { question: '请上网查一下它的定义。' },
    { question: '它的主要缺点是什么？' },
  ]) {
    const result = await ask(input);
    assert.equal(result.clarified, true, input.question);
    assert.equal(result.modelCalls, 1);
    assert.equal(result.plannerHistory, false);
    assert.deepEqual(result.queries, []);
  }
  for (const input of [
    { question: '它的主要缺点是什么？', history },
    { question: '只查知识库，热泵是什么，它的局限有哪些？' },
  ]) {
    const result = await ask(input);
    assert.equal(result.clarified, false, input.question);
    assert.ok(result.queries.length);
  }
});
