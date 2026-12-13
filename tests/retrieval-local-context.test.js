import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareDesktop, preparePortable } from '../src/main/ai/graphs/context.ts';
import { interpretQuestion } from '../src/main/ai/graphs/intent-policy.ts';
import { routeQuestion } from '../src/main/ai/graphs/routing.ts';
import { noDiscussionTrace } from '../src/main/discussion-telemetry.ts';
import { createPortableRag } from '../src/main/portable-rag.js';

const item = { id: 'origin', title: '打开的资料', kind: 'txt' };
const other = { id: 'other', title: '另一份资料', kind: 'txt' };
const hidden = { id: 'hidden', title: '不可见资料', kind: 'txt' };
const qa = { aspect: '第一项', localQuery: 'alpha' };
const qb = { aspect: '第二项', localQuery: 'beta' };
const qc = { aspect: '资料缺口', localQuery: 'no-match' };
const original = '两项分别如何？';
const previous = { question: '上一轮问题', reply: '上一轮回答', state: 'complete', sources: [] };
const ref = (book, text) => ({ kind: 'library', document: book.id, title: book.title, text });
function runFor(scope, overrides = {}) {
  const calls = [];
  const run = {
    item,
    anchor: { scope: 'document', text: '', page: null },
    body: {},
    history: [previous],
    useChapterNotes: false,
    turn: { question: original, sources: [], reply: '' },
    signal: new AbortController().signal,
    retrievalPlan: { scope, queries: [qa, qb, qc] },
    progress() {},
    async publish() {},
    tracing: noDiscussionTrace,
    library: { list: async () => ({ items: [item, other, hidden] }) },
    shelf: {
      search: async (q, options) => {
        calls.push(['library', q, options]);
        if (q === 'no-match') return [];
        const doc = options.only === other.id || options.exclude === item.id ? other : item;
        return [ref(doc, q), ref(doc, '两项共用证据')];
      },
      searchBook: async (id, qs) => {
        calls.push(['pdf', id, qs.map((q) => q.query)]);
        return qs.map(({ query }) => ({ query, sources: query === 'no-match' ? [] : [ref(item, query)] }));
      },
    },
    projects: {
      search: async (q, project, overview, signal, hint) => {
        calls.push(['project', q, hint]);
        return {
          hits:
            q === 'no-match' ? [] : [{ kind: 'project', title: '记录', path: '10-Projects/p/a.md', text: q }],
        };
      },
    },
    ...overrides,
  };
  return { run, calls };
}
async function prepare(run) {
  const route = await routeQuestion(run);
  return route.kind === 'portable' ? preparePortable(run, route) : prepareDesktop(run, route);
}
const inputOf = (answer) => JSON.parse(answer.request.messages.at(-1).content);

for (const kind of ['txt', 'web', 'pdf']) {
  test('当前 ' + kind + ' 先检索每个规划词，保留原问题、历史和缺证项', async () => {
    const { run, calls } = runFor('current', { item: { ...item, kind } });
    const answer = await prepare(run),
      data = inputOf(answer);
    assert.equal(data.question, original);
    assert.equal(answer.request.messages[1].content, previous.question);
    assert.deepEqual(
      calls.map((c) => [c[0], c[1]]),
      kind === 'pdf' ? [['pdf', 'origin']] : ['alpha', 'beta', 'no-match'].map((q) => ['library', q]),
    );
    if (kind === 'pdf') assert.deepEqual(calls[0][2], ['alpha', 'beta', 'no-match']);
    else assert.ok(calls.every((c) => c[2].only === 'origin'));
    assert.deepEqual(data.aspectEvidence, answer.aspectEvidence);
    assert.deepEqual(
      answer.aspectEvidence.map((g) => g.sources),
      kind === 'pdf' ? [[1], [2], []] : [[1, 2], [3, 2], []],
    );
    assert.deepEqual(
      data.evidence.map((e) => e.number),
      kind === 'pdf' ? [1, 2] : [1, 2, 3],
    );
  });
}
for (const scope of ['shelf', 'other', 'projects', 'all']) {
  test('计划在授权的 ' + scope + ' 范围逐项查询', async () => {
    const { run, calls } = runFor(scope, { portable: { allowsDocument: (_origin, id) => id !== hidden.id } });
    run.portable.prepare = () => assert.fail('桌面检索不可取用手机快照');
    const answer = await prepare(run);
    for (const row of calls.filter((c) => c[0] === 'library')) {
      assert.deepEqual(row[2].allowedDocuments, scope === 'other' ? [other.id] : [item.id, other.id]);
      assert.equal(row[2].exclude, scope === 'other' ? item.id : undefined);
    }
    assert.deepEqual(
      calls.filter((c) => c[0] === 'library').map((c) => c[1]),
      scope === 'projects' ? [] : ['alpha', 'beta', 'no-match'],
    );
    assert.deepEqual(
      calls.filter((c) => c[0] === 'project').map((c) => [c[1], c[2]]),
      ['projects', 'all'].includes(scope) ? ['alpha', 'beta', 'no-match'].map((q) => [q, original]) : [],
    );
    assert.deepEqual(answer.aspectEvidence.at(-1), { aspect: '资料缺口', sources: [] });
  });
}
test('点名书籍绑定真实资料 ID，规划词不能选择未被点名的书', async () => {
  const { run, calls } = runFor('shelf');
  run.turn.question = '请解释《另一份资料》里的办法';
  const answer = await prepare(run);
  assert.deepEqual(
    calls.map((c) => c[2].only),
    [other.id, other.id, other.id],
  );
  assert.deepEqual(run.turn.focusDocuments, [other.id]);
  assert.ok(run.turn.sources.every((s) => s.document === other.id));
  assert.equal(inputOf(answer).question, run.turn.question);
});
test('只查知识库从完整索引逐项取证，项目限定可由适配器根据原问题判定', async () => {
  const { run, calls } = runFor('projects', {
    portable: { prepare: () => assert.fail('知识库专查不可读手机快照') },
    library: { list: () => assert.fail('知识库专查不可读取书架') },
  });
  run.turn.question = '只查知识库，pilot 这两项分别是什么？';
  const answer = await prepare(run),
    data = inputOf(answer);
  assert.deepEqual(
    calls,
    [qa, qb, qc].map(({ localQuery }) => ['project', localQuery, run.turn.question]),
  );
  assert.deepEqual(
    data.aspectEvidence.map((g) => g.sources),
    [[1], [2], []],
  );
  assert.equal(data.question, run.turn.question);
  assert.equal(answer.request.messages.length, 2);
  assert.ok(data.evidence.every((e) => e.path === '10-Projects/p/a.md'));
  assert.deepEqual(
    run.turn.lookups.map((l) => [l.query, l.shelfMatches, l.projectMatches]),
    [
      ['alpha', null, 1],
      ['beta', null, 1],
      ['no-match', null, 0],
    ],
  );
});
test('仅选区的子问题都只可引用这一处，邻文、旧对话、书架和项目不被读取', async () => {
  const portable = createPortableRag({ list: () => assert.fail('选区不可读取目录') }, {});
  const { run } = runFor('selection', {
    portable,
    anchor: {
      scope: 'selection',
      text: '仅选中这段',
      page: null,
      start: 5,
      end: 11,
      sourcePrefix: '相邻敏感内容',
    },
  });
  run.turn.question = '只解释选区中的两项。';
  const answer = await prepare(run);
  assert.deepEqual(
    answer.aspectEvidence.map((g) => g.sources),
    [[1], [1], [1]],
  );
  assert.deepEqual(
    run.turn.sources.map((s) => s.text),
    ['仅选中这段'],
  );
  assert.doesNotMatch(JSON.stringify([answer, run.turn.sources]), /相邻敏感内容|上一轮/);
});

test('相同本地词只进入 PDF 检索一次，两项继续使用同一证据编号', async () => {
  const { run, calls } = runFor('current', { item: { ...item, kind: 'pdf' } });
  run.retrievalPlan.queries = [qa, { aspect: '第二项', localQuery: 'ALPHA ' }, qc];
  const answer = await prepare(run);
  assert.deepEqual(calls, [['pdf', 'origin', ['alpha', 'no-match']]]);
  assert.deepEqual(
    answer.aspectEvidence.map((g) => g.sources),
    [[1], [1], []],
  );
});

test('不同本地子题复用 portable 排名，仍保留各自的子题和证据编号', async () => {
  const rag = (await import('../src/shared/reading-rag.cjs')).default;
  const template = { id: 'portable.answer', version: 'v1', sha256: 'fixture', text: 'test' };
  function search(queries) {
    let visits = 0;
    const row = {
      kind: 'project',
      title: 'Alpha',
      path: '10-Projects/demo/p.md',
      get text() {
        visits++;
        return 'alpha';
      },
    };
    const { aspectEvidence } = rag.prepare(
      { document: item.id, title: item.title, question: original, retrieval: { scope: 'projects', queries } },
      [],
      [row],
      template,
    );
    return { visits, aspectEvidence };
  }
  const once = search([qa]),
    twice = search([qa, { aspect: '第二项', localQuery: 'ＡＬＰＨＡ' }]);
  assert.ok(once.visits > 0);
  assert.equal(once.visits, twice.visits);
  assert.deepEqual(twice.aspectEvidence, [
    { aspect: '第一项', sources: [1] },
    { aspect: '第二项', sources: [1] },
  ]);
});

test('全书综述加载当前书页一次并保留章节覆盖、原文出处和单次分组取证', async () => {
  let loads = 0;
  const { run, calls } = runFor('current', {
    item: { ...item, kind: 'pdf' },
    loadBody: async () => {
      loads++;
      return { pages: ['章节证据'] };
    },
    chapterStudy: {
      overview: (_id, pages) => [
        {
          title: '第一章',
          page: 1,
          ready: true,
          summary: ['摘要线索'],
          sources: [{ ...ref(item, pages[0]), page: 1 }],
        },
      ],
    },
  });
  run.turn.question = '请梳理全书主线';
  run.retrievalPlan.queries = [{ aspect: '全书主线', localQuery: '主题脉络' }];
  const answer = await prepare(run);
  assert.equal(loads, 1);
  assert.equal(answer.request.promptId, 'discussion.overview');
  assert.deepEqual(calls, [['pdf', 'origin', ['主题脉络']]]);
  assert.deepEqual(run.turn.chapterCoverage, { total: 1, summarized: ['第一章'], missing: [] });
  assert.ok(answer.aspectEvidence[0].sources.includes(inputOf(answer).chapterContext[0].sources[0]));
});

test('章节比较使用用户原问题建立章节边界，用计划词批量取两侧证据', async () => {
  const { run, calls } = runFor('current', { item: { ...item, kind: 'pdf' } });
  run.turn.question = '跨章节比较前章介绍的六种做法，与后章提到的三个变化，各给原文。';
  run.retrievalPlan.queries = [qa, qb];
  const answer = await prepare(run);
  assert.equal(answer.request.promptId, 'discussion.compare');
  assert.deepEqual(calls, [['pdf', 'origin', ['alpha', 'beta']]]);
  assert.deepEqual(
    inputOf(answer).groups.map((g) => g.sources),
    [[1], [2]],
  );
});

test('当前 TXT 无字面综述命中时仍提供可核对的开篇证据，其余范围不读取当前正文', async () => {
  let loads = 0;
  const { run } = runFor('current', {
    loadBody: async () => {
      loads++;
      return { text: '开篇实际文章' };
    },
  });
  run.turn.question = '请概述整篇资料';
  run.retrievalPlan.queries = [qc];
  const result = await prepare(run);
  assert.equal(loads, 1);
  assert.deepEqual(result.aspectEvidence, [{ aspect: qc.aspect, sources: [1] }]);
  assert.deepEqual(run.turn.sources[0], {
    ...ref(item, '开篇实际文章'),
    page: null,
    sourceStart: 0,
    sourceEnd: 6,
    number: 1,
  });
  const excluded = runFor('other', { loadBody: () => assert.fail('排除当前资料不能读取当前正文') }).run;
  excluded.turn.question = '请概述其他书的要点';
  excluded.retrievalPlan.queries = [qc];
  assert.deepEqual((await prepare(excluded)).aspectEvidence, [{ aspect: qc.aspect, sources: [] }]);
});

test('当前选区普通提问用 portable 的规划词找到其他页，只打开当前书一次', async () => {
  const pdf = { ...item, kind: 'pdf' };
  const reads = [];
  const portable = createPortableRag(
    {
      list: async () => ({ items: [pdf, other] }),
      bodyPath: (id) => {
        reads.push(id);
        return new URL(import.meta.url);
      },
      text: async (id) => {
        assert.equal(id, pdf.id);
        return { body: { pages: ['原选区。附近段落', 'alpha 第一项事实', 'beta 第二项事实'] } };
      },
    },
    {},
  );
  const { run } = runFor('current', {
    item: pdf,
    portable,
    anchor: { scope: 'selection', text: '原选区', page: 1 },
  });
  const answer = await prepare(run),
    data = inputOf(answer);
  assert.deepEqual(reads, [pdf.id]);
  assert.equal(data.question, original);
  assert.deepEqual(
    answer.aspectEvidence.map((g) => g.sources.map((n) => run.turn.sources.find((s) => s.number === n).page)),
    [[2], [3], []],
  );
  assert.ok(run.turn.sources.every((s) => s.document === pdf.id));
});

test('参考选段查面试题时没有自动引用原选段，联合检索的实际结果独立计数', async () => {
  const { run } = runFor('all', { anchor: { scope: 'selection', text: '只用于提炼主题的摘录', page: 18 } });
  run.turn.question = '看下资料库里有没有接近这段话的面试题，有的话把完整的题目和答案给我';
  const answer = await prepare(run);
  assert.doesNotMatch(JSON.stringify(answer.request.messages), /只用于提炼主题的摘录|上一轮问题/);
  assert.deepEqual(
    run.turn.lookups.map((row) => [row.shelfMatches, row.projectMatches]),
    [
      [2, 1],
      [2, 1],
      [0, 0],
    ],
  );
});

test('知识库不可用时保留失败状态；只读选段时不生成来源命中数', async () => {
  const { run } = runFor('projects', {
    projects: { search: async () => ({ hits: [], note: '个人知识库尚未连接。' }) },
  });
  run.turn.question = '去知识库里找面试题';
  await prepare(run);
  assert.ok(
    run.turn.lookups.every(
      (row) => row.projectUnavailable && row.projectMatches === null && row.shelfMatches === null,
    ),
  );
  const { run: selection } = runFor('selection', {
    portable: createPortableRag({}, {}),
    anchor: { scope: 'selection', text: '已提供的原文', page: 18 },
  });
  selection.turn.question = '只看选区';
  await prepare(selection);
  assert.ok(selection.turn.lookups.length > 0);
  assert.ok(selection.turn.lookups.every((row) => row.projectMatches === null && row.shelfMatches === null));
});

test('冲突中的网页主题不影响本地计划、题型筛选和回答，保留讨论原问', async () => {
  const question = '只查知识库里的热泵资料，再上网搜《另一份资料》中的空调面试题。';
  const local = '只查知识库里的热泵资料';
  const { run, calls } = runFor('projects', {
    publicWeb: { enabled: () => assert.fail('本地限定无需查询设备联网设置') },
    library: { list: () => assert.fail('知识库专查不可读取书架') },
    planIntent: async (_run, bounds, effective) => {
      assert.equal(bounds.allowWeb, false);
      assert.equal(effective, local);
      return { scope: 'all', queries: [{ aspect: '热泵', localQuery: '热泵', webQuery: '空调' }] };
    },
  });
  run.turn.question = question;
  Object.assign(run, await interpretQuestion(run));
  assert.deepEqual(run.webIntent, { kind: 'none' });
  assert.equal(run.retrievalPlan.queries[0].webQuery, undefined);
  const answer = await prepare(run);
  assert.deepEqual(calls, [['project', '热泵', local]]);
  assert.equal(inputOf(answer).question, local);
  assert.equal(run.turn.question, question);
});

test('不改写引文、禁止联网、否定排他或正常混查，缺失指代时不借用网页主题', async () => {
  for (const [question, web, effective] of [
    ['只查知识库里“再上网搜补充”的笔记。', false],
    ['只查知识库的热泵笔记，不要再上网搜补充。', false],
    ['别只查知识库，也上网搜热泵。', true],
    ['别只去知识库里找热泵资料，也上网搜公开答案。', true],
    ['不要只到知识库里查热泵，联网查热泵的定义。', true],
    ...['上一条', '前文', '答案', '问题', '上一篇', '该方案的资料'].map((term) => [
      '只查知识库里的' + term + '，再上网搜公开答案。',
      false,
      '只查知识库里的' + term,
    ]),
    ['请你先查知识库，同时也去网上找大气河的定义。', true],
    ['只查知识库里的它，再上网查热泵。', false, '只查知识库里的它'],
    ['只查知识库，再上网搜热泵的工作原理。', false, '只查知识库'],
    ['只查知识库里的资料，再上网搜热泵。', false, '只查知识库里的资料'],
  ]) {
    const { run } = runFor('projects', {
      publicWeb: { enabled: () => true },
      planIntent: async (_run, bounds, actual) => {
        assert.equal(bounds.allowWeb, web, question);
        assert.equal(actual, effective, question);
        return { scope: 'projects', queries: [], clarification: '需要具体对象。' };
      },
    });
    run.turn.question = question;
    const { retrievalPlan } = await interpretQuestion(run);
    assert.equal(retrievalPlan.clarification, '需要具体对象。', question);
    assert.deepEqual(retrievalPlan.queries, []);
  }
});
