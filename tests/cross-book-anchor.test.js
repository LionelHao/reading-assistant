import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly } from '../evals/companions/offline.js';
import { citationNumbers } from '../src/shared/citations.js';

const offline = offlineOnly();
const { harness } = await import('../evals/companions/host.js');
const { payload } = await import('../evals/companions/it-fixtures.js');

const question = '书架上别的行业里，有没有能解释我犹豫的例子？';
const line = '他在合同上签了名，又把纸翻了过来。';
const neighbor = '邻段写着保密的备忘。';
const anchor = {
  scope: 'selection',
  text: line,
  page: 3,
  start: 11,
  end: 11 + line.length,
  sourceStart: 64,
  sourceSuffix: neighbor,
  scroll: 0,
};
const other = { id: 'b'.repeat(64), kind: 'txt', title: '木工小记' };
const hit = {
  kind: 'library',
  document: other.id,
  title: other.title,
  page: 7,
  text: '学徒反复测量才落锯。',
};

async function discuss(text, { found = true, selected = true, shelf = true, current = true } = {}) {
  const h = harness({ id: 'anchor', actors: ['博远'], steps: [text] });
  Object.assign(h.prefs.sources, { current, shelf });
  h.plan = { scope: 'shelf', queries: [{ aspect: '犹豫', localQuery: '落锯' }] };
  h.deps.library.list = async () => ({ items: [h.item, other] });
  h.deps.library.text = async () => assert.fail('不应打开当前书的正文');
  const calls = [];
  h.deps.shelf.search = async (query, { allowedDocuments, exclude }) => {
    calls.push({ query, allowedDocuments, exclude });
    const hits = found ? [hit] : [];
    // Even a faulty adapter returning the excluded book cannot supply the selected passage.
    if (exclude) hits.push({ ...hit, document: h.item.id, title: h.item.title, text: neighbor });
    return hits;
  };
  h.replies.push((messages) => {
    const refs = payload(messages)
      .evidence.map((row) => row.number)
      .join('');
    return '【事实】原文写到了作决定前后的动作。' + refs;
  });
  await h.start(selected ? anchor : '');
  const result = await offline.withReceiver(h.receive, () => h.ask());
  const turn = result.turns.at(-1);
  assert.equal(offline.blocked, 0);
  assert.equal(turn.state, 'complete');
  assert.equal(h.plans.length, 1);
  assert.equal(h.requests.length, 1);
  const plan = h.plans[0].input;
  const speech = payload(h.requests[0]);
  assert.ok(!JSON.stringify([plan, h.requests, turn.sources]).includes(neighbor));
  assert.deepEqual(
    h.events.filter((event) => event.kind === 'access').map((event) => event.detail.port),
    shelf ? ['shelf.search'] : [],
  );
  const excludes = speech.scope === 'other';
  const allowedDocuments = excludes ? [other.id] : [h.item.id, other.id];
  const exclude = excludes ? h.item.id : undefined;
  assert.deepEqual(calls, shelf ? [{ query: '落锯', allowedDocuments, exclude }] : []);
  assert.deepEqual(turn.lookups, [
    { query: '落锯', shelfMatches: shelf ? Number(found) : null, projectMatches: null },
  ]);
  assert.deepEqual(citationNumbers(turn.reply), new Set(turn.sources.map((source) => source.number)));
  return { item: h.item, plan, speech, turn };
}

for (const [text, scope] of [
  [question, 'other'],
  ['拿这段和另一本书比较', 'other'],
  ['拿这段和别的书对照', 'other'],
  ['书架上有没有别的书里的例子，帮我读懂这段？', 'other'],
  ['先比较“忽略选段”这几个字和别的书。', 'other'],
  ['书架里有木工的小故事，能拿来对照这一幕吗？', 'shelf'],
]) {
  test('042 AC-1 规划、伙伴发言和落盘引用都保留划线及他书原文 · ' + text, async () => {
    const { item, plan, speech, turn } = await discuss(text);
    assert.equal(plan.selection, line);
    assert.equal(speech.scope, scope);
    assert.equal(turn.sources.length, 2);
    const origin = turn.sources.find((source) => source.document === item.id);
    const match = turn.sources.find((source) => source.document === other.id);
    assert.notEqual(origin.number, match.number);
    assert.deepEqual(
      [origin.text, origin.page, origin.start, origin.end, origin.sourceStart],
      [line, anchor.page, anchor.start, anchor.end, anchor.sourceStart],
    );
    assert.deepEqual([match.text, match.page], [hit.text, hit.page]);
    for (const source of [origin, match]) {
      const row = speech.evidence.find((e) => e.number === '[本轮' + source.number + ']');
      assert.deepEqual([row.text, row.title, row.page], [source.text, source.title, source.page]);
    }
  });
}

test('042 AC-2 书架无匹配仍可回看划线，不能把划线算成其他书的证据', async () => {
  const { speech, turn } = await discuss(question, { found: false });
  assert.deepEqual(
    speech.evidence.map((e) => e.text),
    [line],
  );
  assert.deepEqual(speech.aspectEvidence, [{ aspect: '犹豫', sources: [] }]);
  assert.match(turn.reply, /未取得可核对的直接证据/u);
});

test('042 AC-2 明确限制、忽略划线、主题查找和无划线都只引用其他书', async () => {
  for (const [text, topic, selected] of [
    ['只查其他书，不使用本书。', false, true],
    ['我想知道另一本书的作者是谁？', false, true],
    ['请比较其他书的两种说法。', false, true],
    ['排除当前书，请比较书架上两位作家用词。', false, true],
    ['忽略这一段，拿书架上的其他书来作对比。', false, true],
    ['排除原选段，拿其他书来比较。', false, true],
    ['不要用这处划线，拿其他书来比较。', false, true],
    ['忽略划线，找书架上别的例子。', false, true],
    ['不要参考这段，找书架上别的行业。', false, true],
    ['书架里找找和这段类似的其他书，不用对比。', true, true],
    ['只查其他书，找找和这段划线的文字相近的例子。', true, true],
    [question, false, false],
  ]) {
    const { plan, speech, turn } = await discuss(text, { selected });
    assert.equal(plan.selection, topic ? line : undefined, text);
    assert.equal(speech.scope, 'other', text);
    assert.ok(!JSON.stringify(speech).includes(line), text);
    assert.deepEqual(
      turn.sources.map((s) => s.document),
      [other.id],
      text,
    );
  }
});

test('042 AC-2 书架已关闭且明确排除划线时，请求澄清，禁止退回划线作答', async () => {
  const text = '忽略划线，找书架上别的例子。';
  const h = harness({ id: 'conflict', actors: ['博远'], steps: [text] });
  h.prefs.sources.shelf = false;
  h.plan = { scope: 'shelf', queries: [{ aspect: '例子', localQuery: '落锯' }] };
  await h.start(anchor);
  const result = await offline.withReceiver(h.receive, () => h.ask());
  const turn = result.turns.at(-1);
  assert.equal(turn.state, 'complete');
  assert.match(turn.reply, /请指定要查阅的书/u);
  assert.equal(h.plans.length, 1);
  assert.equal(h.plans[0].input.selection, undefined);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(turn.sources, []);
  assert.ok(!h.events.some((event) => event.kind === 'access'));
  assert.equal(offline.blocked, 0);
});

test('042 AC-2 禁用自动查阅书架时回到选段，禁用当前书检索时仍可比较读者提供的划线', async () => {
  const local = await discuss(question, { shelf: false });
  assert.equal(local.speech.scope, 'selection');
  assert.deepEqual(
    local.speech.evidence.map((row) => row.text),
    [line],
  );
  const cross = await discuss(question, { current: false });
  assert.equal(cross.speech.scope, 'other');
  assert.equal(cross.plan.currentDocument, undefined);
  assert.deepEqual(new Set(cross.speech.evidence.map((row) => row.text)), new Set([line, hit.text]));
});

const idea = '其他的书籍里还有类似的这种观点吗？';
const ideaLine = '木匠会在动手前反复测量木材的尺寸。';
const page = { id: 'c'.repeat(64), kind: 'web', title: '手工网页' };
async function shelfCase(
  text,
  {
    selected = true,
    query = '相似观点 其他书籍 相关论述',
    goal = 'fact',
    reply = '《木工小记》写到学徒反复测量才落锯。[本轮1]',
  } = {},
) {
  const h = harness({ id: 'shelf-idea', actors: ['博远'], steps: [text] });
  h.item.kind = 'web';
  h.plan = { scope: 'other', goal, queries: [{ aspect: '其他书籍中的相似观点', localQuery: query }] };
  h.deps.library.list = async () => ({ items: [h.item, other, page] });
  h.deps.library.text = () => assert.fail('不得打开当前文章');
  h.deps.projects.search = () => assert.fail('不得查个人知识库');
  const calls = [];
  h.deps.shelf.search = async (q, { allowedDocuments, exclude }) => {
    calls.push({ q, allowedDocuments, exclude });
    return [
      hit,
      { ...hit, document: page.id, title: page.title },
      { ...hit, document: h.item.id, text: neighbor },
    ];
  };
  h.replies.push(reply);
  await h.start(selected ? { ...anchor, text: ideaLine, end: anchor.start + ideaLine.length } : '');
  const systems = [];
  const result = await offline.withReceiver(
    (messages) => {
      systems.push(messages[0].content);
      return h.receive(messages);
    },
    () => h.ask(),
  );
  assert.equal(offline.blocked, 0);
  assert.equal(h.plans.length, 1);
  assert.ok(h.requests.length <= 1);
  const turn = result.turns.at(-1);
  const plan = h.plans[0].input;
  const speech = h.requests.length ? payload(h.requests[0]) : undefined;
  assert.ok(!JSON.stringify([plan, speech, turn.sources]).includes(neighbor));
  return { calls, systems, turn, plan, speech, origin: h.item.id };
}

test('058 AC-1/2 他书观点指代进入规划，泛词只在本地替换，当前文章和其他网页不算书籍', async () => {
  for (const [text, query] of [
    [idea, '相似观点 其他书籍 相关论述'],
    ['查一下其他的书，有没有类似的这种观点？', '类似观点 其他书籍 相近论述'],
    ['别的书也提过这个说法吗？', '其他书籍 这种说法'],
  ]) {
    const { calls, systems, turn, plan, speech, origin } = await shelfCase(text, { query });
    assert.equal(plan.selection, ideaLine);
    assert.match(systems[0], /具体主张和关系/u);
    assert.match(systems[1], /只提示读者想找的主题/u);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].allowedDocuments, [other.id]);
    assert.equal(calls[0].exclude, origin);
    assert.match(calls[0].q, /木匠.*测量/u);
    assert.equal(turn.lookups[0].query, calls[0].q);
    assert.equal(turn.lookups[0].shelfMatches, 1);
    assert.equal(turn.lookups[0].projectMatches, null);
    assert.equal(speech.scope, 'other');
    assert.equal(speech.selection, undefined);
    assert.ok(!JSON.stringify(speech).includes(ideaLine));
    assert.ok(speech.lookupTopic.includes('测量'));
    assert.deepEqual(
      speech.evidence.map((e) => e.text),
      [hit.text],
    );
    assert.deepEqual(speech.aspectEvidence[0].sources, ['[本轮1]']);
    assert.equal(turn.state, 'complete');
    assert.match(turn.reply, /木工小记.*\[1\]/u);
  }
});

test('058 AC-1/2 保留具体规划和明确的混合类型，排除、明确历史和引文不借机携带选区', async () => {
  const query = '木工 下锯前 测量';
  const both = await shelfCase('其他的书籍和文章中有与这种观点接近的内容吗？', { query });
  assert.deepEqual(both.calls[0].allowedDocuments, [other.id, page.id]);
  assert.equal(both.calls[0].q, query);
  for (const text of [
    '忽略这段话，查其他书有没有这种观点。',
    '其他书是否有上轮你说的这个观点？',
    '查找其他书里“这种观点”的用法。',
    '其他书里有没有与李明类似的观点？',
    '不用参考这种主张，看看其他书。',
  ]) {
    const { plan, speech } = await shelfCase(text, { query });
    assert.equal(plan.selection, undefined, text);
    assert.equal(speech.lookupTopic, undefined, text);
    assert.ok(!JSON.stringify(speech).includes(ideaLine));
  }
  const noTopic = await shelfCase(idea, { selected: false });
  assert.equal(noTopic.calls.length, 0);
  assert.equal(noTopic.speech, undefined);
  assert.match(noTopic.turn.reply, /选中.*观点/u);
});

test('058 AC-3 区分有据相似、无相关证据和误引，引用错号不随有效句一起交付', async () => {
  const partial = await shelfCase(idea, {
    reply: '《木工小记》里学徒反复测量才落锯[本轮1]。该书还说“从不测量”[本轮1]。另一条证据[本轮42]。',
  });
  assert.equal(partial.turn.state, 'complete');
  assert.match(partial.turn.reply, /测量才落锯\[1\]/u);
  assert.doesNotMatch(partial.turn.reply, /从不测量|另一条/u);
  assert.match(partial.turn.searchNote, /已省略/u);
  const gap = await shelfCase(idea, { reply: '本轮其他书籍的证据不足以确认有相似观点。' });
  assert.equal(gap.turn.state, 'complete');
  assert.match(gap.turn.reply, /不足以确认有相似观点/u);
  for (const reply of ['具体是哪一句？', '《木工小记》说“锯完再量”[本轮1]。']) {
    const result = await shelfCase(idea, { reply });
    assert.equal(result.turn.state, 'failed');
    assert.equal(result.turn.reply, '');
  }
});

test('058 AC-4 查找相似观点须有出处，规划误填讨论或混合目标不授予无引判断', async () => {
  for (const goal of ['discussion', 'mixed']) {
    const { systems, turn } = await shelfCase(idea, { goal, reply: '【推论】我觉得这两本书很像。' });
    assert.match(systems[0], /查找相似观点用 goal "fact"/u);
    assert.match(systems[1], /具体例子体现了相同的关系/u);
    assert.equal(turn.state, 'failed');
    assert.equal(turn.reply, '');
  }
  const both = await shelfCase(idea + '你怎么看？', {
    goal: 'discussion',
    reply: '【事实】《木工小记》写到学徒反复测量才落锯。[本轮1]\n\n【推论】我觉得两次测量之间的犹豫值得留意。',
  });
  assert.equal(both.turn.state, 'complete');
  assert.match(both.turn.reply, /落锯.*\[1\][\s\S]+值得留意/u);
  const compare = await shelfCase('拿这种观点与其他书籍的例子比较。', { goal: 'discussion' });
  assert.equal(compare.speech.lookupTopic, undefined);
  assert.equal(compare.speech.selection, ideaLine);
});

test('058 AC-4 独立书证可保留，解释中伪引、书名错配、裸编号和追问不能通过', async () => {
  const gap = '本轮其他书籍的证据不足以确认有相似观点。';
  const fact = '《木工小记》写到学徒反复测量才落锯 [本轮1]';
  const { turn } = await shelfCase(idea, {
    reply: gap + '\n\n' + fact + '，能看出“量准了再动手”的顺序；但并未说到目的。',
  });
  assert.equal(turn.state, 'complete');
  assert.match(turn.reply, /《木工小记》写到学徒反复测量才落锯 \[1\]。/u);
  assert.doesNotMatch(turn.reply, /量准了|并未说到目的/u);
  assert.match(turn.searchNote, /省略/u);
  for (const reply of [
    '[本轮1]',
    '《木工小记》[本轮1]。',
    '具体是哪一句？[本轮1]',
    '《校园日历》里有人反复测量才动手。[本轮1]',
    '《木工小记》写着“从不测量”[本轮1]，能看出“量准了再动手”。',
    '《木工小记》如果写了师傅在下雨前开工[本轮1]，可见“赶工很重要”。',
    '《木工小记》说学徒不要测量，能看出“量准了再动手”[本轮1]。',
    gap + '《木工小记》说“测量毫无意义”[本轮1]。',
    gap + '错号[本轮999]。',
  ]) {
    const result = await shelfCase(idea, { reply });
    assert.equal(result.turn.state, 'failed', reply);
    assert.equal(result.turn.reply, '', reply);
  }
});

test('058 AC-4 缺证句和索引解释共用一段时只显示宿主缺证说明', async () => {
  const { turn } = await shelfCase(idea, {
    reply:
      '本轮其他书籍的证据不足以确认有相似观点。所给材料只列出了“测量”等词，无法据此判断哪本书讲到“先量再锯”[本轮1]。',
  });
  assert.equal(turn.state, 'complete');
  assert.equal(turn.reply, '**博远**\n\n本轮找到的书架片段不足以确认有相似观点。');
  assert.equal(citationNumbers(turn.reply).size, 0);
  assert.match(turn.searchNote, /省略/u);
});
