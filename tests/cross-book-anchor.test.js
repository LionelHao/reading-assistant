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
      .evidence.map((row) => '[' + row.number + ']')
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
      const row = speech.evidence.find((e) => e.number === source.number);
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
