import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';
import { citationNumbers } from '../src/shared/citations.js';

const offline = offlineOnly();
const { harness } = await import('../evals/companions/host.js');
const { payload } = await import('../evals/companions/it-fixtures.js');

const principle = '让读者少做重复动作，先简化最常用的入口。';
const idea = '熟悉一门手艺的人，往往也更能分辨作品的好坏。';
const book = { id: 'b'.repeat(64), kind: 'pdf', title: '工坊札记' };
const article = { id: 'c'.repeat(64), kind: 'web', title: '工坊网页' };
const example = '老师傅一摸接缝就能分出榫卯工艺的优劣。';
const index = '索引。木匠、工艺、接缝。';
const projects = [
  ['纸舟', '借阅登记需要先选书目，再填写借阅人。'],
  ['柳笺', '收集勘误。'],
  ['石桥', '编排课程。'],
  ['禾仓', '管理库存。'],
  ['树影', '整理旧照片。'],
  ['竹简', '制作字卡。'],
  ['折页', '编写展览手册。'],
  ['灯塔', '安排值班。'],
  ['松针', '记录鸟类观察。'],
].map(([title, text]) => ({
  kind: 'project',
  title,
  text,
  path: '10-Projects/' + title + '/简介.md',
  locator: 'L5-L8',
}));

const inventory = {
  scope: 'projects',
  goal: 'fact',
  task: { selection: 'none', operation: 'inventory' },
  queries: [{ aspect: '项目的现有用途', localQuery: '工作流程' }],
};
const recommendation = {
  ...inventory,
  goal: 'mixed',
  task: { selection: 'evidence', operation: 'inventory' },
};
const topic = {
  scope: 'other',
  goal: 'fact',
  task: { selection: 'topic', operation: 'search', material: 'books', subject: '经验与辨别优劣的关系' },
  queries: [{ aspect: '技艺和鉴赏力', localQuery: '行家 识别 作品质量' }],
};

function fact(id, number, text) {
  return { id, kind: 'fact', text, aspect: 1, sources: ['[本轮' + number + ']'] };
}

// Exercise the real host, planner adapter, retrieval ports, speaker and memory
// store. Only the two model responses and the local collection are synthetic.
async function runCase(question, plan, records, options = {}) {
  const { line = principle, passage = example, state = 'complete', unavailable = false } = options;
  const h = harness({ id: 'semantic', actors: ['博远'], steps: [question] });
  h.item.kind = options.originKind ?? 'web';
  h.plan = plan;
  const calls = [];
  let catalogues = 0;
  h.deps.library.list = async () => {
    catalogues++;
    return { items: [h.item, book, article] };
  };
  h.deps.library.text = () => assert.fail('不得打开相邻段落');
  h.deps.publicWeb.enabled = async () => true;
  h.deps.publicWeb.search = () => assert.fail('本轮没有联网授权');
  h.deps.projects.search = async (query, project, overview, signal, hint, sources, catalog) => {
    calls.push({ query, catalog });
    if (unavailable) return { hits: [], note: '目录版本无法核实。' };
    if (options.empty) return { hits: [], projectCount: 0 };
    return catalog ? { hits: projects, projectCount: projects.length } : { hits: [projects[0]] };
  };
  h.deps.shelf.search = async (query, { exclude, allowedDocuments }) => {
    calls.push({ query, exclude, allowedDocuments });
    // A faulty adapter includes the originating article and an unrelated page.
    return [h.item, article, book].map(({ id, title }) => ({
      kind: 'library',
      document: id,
      title,
      text: id === book.id ? passage : '越界网页正文',
      page: 16,
    }));
  };
  if (records.length) h.replies.push(records.map((record) => JSON.stringify(record)).join('\n'));
  await h.start({
    scope: 'selection',
    text: line,
    page: 3,
    start: 8,
    end: 8 + line.length,
    sourcePrefix: '保密邻文',
  });
  if (options.history)
    await h.store.update(h.id, (session) =>
      session.turns.push({ question: '旧问题', state: 'complete', reply: '旧答案', sources: [] }),
    );
  const session = await offline.withReceiver(h.receive, () => h.ask());
  const turn = session.turns.at(-1);
  assert.equal(offline.blocked, 0);
  assert.equal(h.plans.length, 1);
  assert.equal(h.requests.length, Number(records.length > 0), turn.error);
  assert.equal(turn.state, state, turn.error);
  assert.equal(h.queued.length, 1);
  assert.deepEqual(h.queued[0], turn);
  assert.deepEqual((await h.turns()).at(-1), turn);
  assert.equal(turn.speeches[0].state, state);
  const input = h.plans[0].input;
  assert.doesNotMatch(
    JSON.stringify([input, h.requests, turn.sources]),
    /旧问题|旧答案|保密邻文|越界网页正文/u,
  );
  for (const notice of h.sent) {
    assert.doesNotMatch(notice.reply, /"kind"|"dependsOn"|"sources"|\[本轮/u);
    assert.doesNotMatch(notice.speeches[0].text, /"kind"|"dependsOn"|"sources"|\[本轮/u);
    assert.ok([...citationNumbers(notice.reply)].every((n) => notice.sources.some((s) => s.number === n)));
  }
  const ports = h.events.filter((e) => e.kind === 'access').map((e) => e.detail.port);
  assert.equal(catalogues, Number(ports.includes('shelf.search')));
  return { turn, input, speech: payload(h.requests[0]), origin: h.item.id, calls, ports, notices: h.sent };
}

test('059 AC-1/2/5 口语化知识库盘点只查一次，九个项目逐项落盘，未请求解读时不带划线', async () => {
  const records = projects.map(({ title, text }, i) => fact('f' + i, i + 1, title + text));
  const { turn, input, speech, calls, ports } = await runCase(
    '请看一下我知识库里收录的项目，一共有几个项目？各自有什么用途？',
    inventory,
    records,
    { history: true },
  );
  assert.deepEqual(ports, ['projects.search']);
  assert.deepEqual(calls, [{ query: '工作流程', catalog: true }]);
  assert.equal(input.selection, undefined);
  assert.equal(input.access.inventory, true);
  assert.equal(speech.assignment.operation, 'inventory');
  assert.ok(!JSON.stringify(speech).includes(principle));
  assert.equal(turn.lookups[0].projectMatches, 9);
  assert.deepEqual(
    speech.evidence.map((e) => e.path),
    projects.map((p) => p.path),
  );
  assert.deepEqual(
    [...citationNumbers(turn.reply)],
    projects.map((_, i) => i + 1),
  );
  for (const record of records) assert.ok(turn.reply.includes(record.text));
});

const original =
  '仔细理解一下这段话，然后看看我现在知识库里面做的这些项目，看看哪个项目可以按照这个建议来进一步提升产品力？';
const variant = '结合这段话，查我的知识库里的项目清单，先在哪儿动刀合算？';
const choice = '纸舟最值得先试。常借的书可以直接从上次记录带出，少翻一次目录。';
const basis = [
  { id: 'a', kind: 'quote', text: principle, sources: ['[本轮1]'] },
  fact('b', 2, '纸舟借阅登记需要先选书目，再填写借阅人。'),
];
const judgment = { id: 'j', kind: 'judgment', text: choice, dependsOn: ['a', 'b'] };

for (const question of [original, variant]) {
  test('059 AC-2/3/5 在九个项目中选择，伙伴用自己的话说明理由 · ' + question, async () => {
    const { input, speech, calls, turn, ports } = await runCase(
      question,
      recommendation,
      [...basis, judgment],
      {
        history: true,
      },
    );
    assert.deepEqual(ports, ['projects.search']);
    assert.deepEqual(calls, [{ query: '工作流程', catalog: true }]);
    assert.equal(input.access.selection, 'evidence');
    assert.equal(input.selection, principle);
    assert.equal(speech.assignment.goal, 'mixed');
    assert.deepEqual(speech.assignment.checks, [1]);
    assert.equal(speech.assignment.requiresJudgment, true);
    assert.ok(speech.assignment.allowedKinds.includes('judgment'));
    assert.equal(speech.assignment.operation, 'inventory');
    assert.equal(speech.assignment.selection, 'evidence');
    assert.equal(speech.selection, principle);
    assert.equal(speech.evidence[0].text, principle);
    assert.deepEqual(
      speech.aspectEvidence[0].sources,
      projects.map((_, i) => '[本轮' + (i + 2) + ']'),
    );
    assert.equal(turn.sources[0].start, 8);
    assert.equal(turn.sources[1].path, projects[0].path);
    assert.equal(turn.sources[1].locator, projects[0].locator);
    assert.equal(turn.lookups[0].projectMatches, 9);
    assert.deepEqual([...citationNumbers(turn.reply)], [1, 2]);
    for (const text of [principle, basis[1].text, choice]) assert.ok(turn.reply.includes(text));
  });
}

test('059 AC-3/5 一项误引只影响它和它的依赖，另一项推荐与引用全程保留', async () => {
  const wrong = { id: 'bad', kind: 'quote', text: '杜撰的项目细节', sources: ['[本轮3]'], aspect: 1 };
  const dependent = { id: 'next', kind: 'judgment', text: '缺少前提的推荐', dependsOn: [wrong.id] };
  const { turn, notices } = await runCase(variant, recommendation, [...basis, wrong, dependent, judgment]);
  assert.ok(turn.reply.includes(choice));
  assert.ok(turn.reply.includes(basis[1].text));
  assert.deepEqual([...citationNumbers(turn.reply)], [1, 2]);
  assert.match(turn.searchNote, /省略/u);
  for (const notice of notices) {
    assert.doesNotMatch(notice.reply, /杜撰的项目细节|缺少前提的推荐|\[3\]/u);
    assert.doesNotMatch(notice.speeches[0].text, /杜撰的项目细节|缺少前提的推荐|\[3\]/u);
  }
});

test('059 AC-3/4/5 同一混合任务缺判断仍保留事实，项目目录不可用时不凭文章生成', async () => {
  const missing = await runCase(variant, recommendation, basis, { state: 'failed' });
  assert.match(missing.turn.error, /判断/u);
  assert.ok(missing.turn.reply.includes(basis[1].text));
  const unavailable = await runCase(variant, recommendation, [], { state: 'failed', unavailable: true });
  assert.deepEqual(unavailable.ports, ['projects.search']);
  assert.equal(unavailable.turn.lookups[0].projectUnavailable, true);
  assert.equal(unavailable.turn.reply, '');
});

test('059 AC-2/4 已核实的空目录显示零命中，不请求发言', async () => {
  const { turn, calls, ports } = await runCase('我个人知识库里有多少个项目？', inventory, [], {
    empty: true,
  });
  assert.deepEqual(ports, ['projects.search']);
  assert.deepEqual(calls, [{ query: '工作流程', catalog: true }]);
  assert.equal(turn.lookups[0].projectMatches, 0);
  assert.ok(!turn.lookups[0].projectUnavailable);
  assert.match(turn.searchNote, /共 0 个/u);
  assert.equal(citationNumbers(turn.reply).size, 0);
});

for (const question of [
  '你查一下，还有其他的书籍有类似的这种观点吗？',
  '有哪些其他资料里的专著印证了这段话？',
]) {
  test('059 AC-1/2/5 选段可供理解，仅以书籍为证 · ' + question, async () => {
    const record = fact('f', 1, '《工坊札记》里，老师傅能凭接缝的手感辨别工艺优劣。');
    const { input, speech, turn, calls, ports, origin } = await runCase(question, topic, [record], {
      line: idea,
    });
    assert.equal(input.selection, idea);
    assert.deepEqual(ports, ['shelf.search']);
    assert.deepEqual(calls, [{ query: '行家 识别 作品质量', exclude: origin, allowedDocuments: [book.id] }]);
    assert.equal(speech.assignment.selection, 'topic');
    assert.deepEqual(speech.assignment.checks, [1]);
    assert.deepEqual(speech.assignment.allowedKinds, ['fact', 'quote', 'gap']);
    assert.equal(speech.assignment.requiresJudgment, false);
    assert.deepEqual(speech.lookupTopic, [topic.task.subject]);
    assert.ok(!JSON.stringify(speech).includes(idea));
    assert.deepEqual(
      speech.evidence.map((e) => e.text),
      [example],
    );
    assert.deepEqual(
      turn.sources.map((s) => s.document),
      [book.id],
    );
    assert.equal(turn.sources[0].page, 16);
    assert.ok(turn.reply.includes(record.text));
    assert.deepEqual([...citationNumbers(turn.reply)], [1]);
  });
}

test('059 AC-1/2 模型不能把仅供查找的选段改为引用，亦不能添加联网授权', async () => {
  const plan = {
    ...topic,
    task: { ...topic.task, selection: 'evidence' },
    queries: [{ ...topic.queries[0], webQuery: '判断力与经验' }],
  };
  const { input, speech, turn, ports } = await runCase(
    '只查其他书，找和这段话接近的例子。',
    plan,
    [fact('f', 1, '老师傅靠接缝的手感判断工艺。')],
    { line: idea, history: true },
  );
  assert.equal(input.selection, idea);
  assert.equal(input.access.selection, 'topic');
  assert.equal(input.bounds.allowWeb, false);
  assert.deepEqual(ports, ['shelf.search']);
  assert.equal(speech.assignment.selection, 'topic');
  assert.ok(!JSON.stringify([speech, turn.sources]).includes(idea));
  assert.deepEqual(
    turn.sources.map((s) => s.document),
    [book.id],
  );
  assert.deepEqual([...citationNumbers(turn.reply)], [1]);
});

test('059 AC-1/2 主题与查找要点照抄划线时，发言载荷仍不得含原文', async () => {
  const plan = {
    ...topic,
    task: { ...topic.task, subject: idea },
    queries: [{ ...topic.queries[0], aspect: '查找体现以下观点的例子。' + idea }],
  };
  const { input, speech, turn, ports } = await runCase(
    '只查其他书，找和这段话接近的例子。',
    plan,
    [fact('f', 1, '老师傅靠接缝的手感判断工艺。')],
    { line: idea, history: true },
  );
  assert.equal(input.selection, idea);
  assert.deepEqual(ports, ['shelf.search']);
  assert.equal(speech.assignment.selection, 'topic');
  assert.ok(!JSON.stringify(speech).includes(idea));
  assert.deepEqual(speech.aspectEvidence[0].sources, ['[本轮1]']);
  assert.deepEqual(
    turn.sources.map((s) => s.document),
    [book.id],
  );
  assert.deepEqual([...citationNumbers(turn.reply)], [1]);
});

test('059 AC-3/5 仅有索引词时通过明确缺证项作答，无需特定句式或引用', async () => {
  const { turn, ports } = await runCase(
    '别的书中，能找出与这段话遥相呼应的论述吗？',
    topic,
    [{ id: 'g', kind: 'gap', aspect: 1 }],
    { line: idea, passage: index },
  );
  assert.deepEqual(ports, ['shelf.search']);
  assert.equal(turn.lookups[0].shelfMatches, 1);
  assert.match(turn.reply, /不足|未取得|缺少/u);
  assert.equal(citationNumbers(turn.reply).size, 0);
});

test('059 AC-1/2/5 模型不可将单项目检索改为盘点，也不能通过矛盾指代恢复已排除的划线', async () => {
  for (const question of [
    '看看我知识库里的纸舟项目有哪些功能？',
    '忽略划线，查我知识库里与这段话有关的项目。',
  ]) {
    const plan = { ...inventory, task: { selection: 'evidence', operation: 'inventory' } };
    const { input, speech, ports, calls, turn } = await runCase(
      question,
      plan,
      [fact('f', 1, projects[0].text)],
      {
        history: true,
      },
    );
    assert.deepEqual(ports, ['projects.search']);
    assert.deepEqual(calls, [{ query: '工作流程', catalog: false }]);
    assert.equal(input.access.inventory, false);
    assert.equal(speech.assignment.operation, 'search');
    assert.equal(speech.assignment.selection, 'none');
    assert.ok(!JSON.stringify([input, speech, turn.sources]).includes(principle));
    assert.deepEqual(
      turn.sources.map((s) => s.path),
      [projects[0].path],
    );
  }
});

test('059 AC-1/2 强制限定选段优先于模型的项目盘点计划', async () => {
  const { input, speech, turn, ports } = await runCase(
    '只看这段。请解释选中文本。',
    inventory,
    [fact('f', 1, '划线主张简化常用入口，减少重复动作。')],
    { history: true },
  );
  assert.equal(input.selection, principle);
  assert.equal(input.access.inventory, false);
  assert.equal(speech.assignment.selection, 'evidence');
  assert.equal(speech.assignment.limited, true);
  assert.deepEqual(ports, []);
  assert.deepEqual(
    speech.evidence.map((e) => e.text),
    [principle],
  );
  assert.deepEqual(
    turn.sources.map((s) => s.text),
    [principle],
  );
  assert.match(turn.reply, /简化常用入口/u);
});

test('059 AC-1/3 未限定来源的开放邀评由模型决定直接发表判断', async () => {
  const text = '先改写。理清内容以后，排版才有稳定的依据。';
  const { turn, speech, ports } = await runCase(
    '依你之见，把精力花在排版还是改写上更划算？',
    { scope: 'current', goal: 'opinion', task: { selection: 'none', operation: 'direct' }, queries: [] },
    [{ id: 'j', kind: 'judgment', text }],
  );
  assert.deepEqual(ports, []);
  assert.equal(speech.assignment.goal, 'opinion');
  assert.equal(speech.assignment.operation, 'direct');
  assert.ok(!JSON.stringify(speech).includes(principle));
  assert.ok(turn.reply.includes(text));
  assert.deepEqual(turn.sources, []);
});

test('059 AC-1 查证不能被直接讨论绕过，知识库服务异常与零命中分开处理', async () => {
  const blocked = await runCase(
    '先查证出处，再说说你的看法。',
    {
      scope: 'current',
      goal: 'opinion',
      task: { selection: 'none', operation: 'direct' },
      queries: [],
    },
    [],
    { state: 'failed' },
  );
  assert.equal(blocked.input.access.direct, false);
  assert.deepEqual(blocked.ports, []);
  const unavailable = await runCase(
    '查一下我的知识库里的纸舟项目。',
    {
      ...inventory,
      task: { selection: 'none', operation: 'search' },
    },
    [],
    { state: 'failed', unavailable: true },
  );
  assert.equal(unavailable.turn.lookups[0].projectUnavailable, true);
  assert.match(unavailable.turn.error, /知识库/u);
  assert.equal(unavailable.turn.reply, '');
});

test('059 AC-2 书架范围内仅用划线作主题时，当前文档不能作为搜索命中返回', async () => {
  const { calls, origin, turn } = await runCase(
    '请在书架中查找与这段话相近的材料。',
    { ...topic, scope: 'shelf' },
    [fact('f', 1, '《工坊札记》里，老师傅能辨别工艺优劣。')],
    { line: idea, originKind: 'pdf' },
  );
  assert.equal(calls[0].exclude, origin);
  assert.ok(!calls[0].allowedDocuments.includes(origin));
  assert.ok(!turn.sources.some((s) => s.document === origin));
});

test('059 AC-1 资料类型只约束书架，未使用的提示不改变工具，错误的书架筛选不能放大范围', async () => {
  const { turn, calls } = await runCase(
    '请查我知识库中的项目清单。',
    { ...inventory, task: { ...inventory.task, material: 'work' } },
    [fact('f', 1, '纸舟借阅登记需要先选书目。')],
  );
  assert.equal(turn.lookups[0].projectMatches, 9);
  assert.deepEqual(calls, [{ query: '工作流程', catalog: true }]);
  const invalid = await runCase(
    '查查其他书籍里有没有类似的观点？',
    { ...topic, task: { ...topic.task, material: 'work' } },
    [],
    { line: idea, state: 'failed' },
  );
  assert.deepEqual(invalid.ports, []);
  assert.match(invalid.turn.error, /规划格式无效/u);
});
