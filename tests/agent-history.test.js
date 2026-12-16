import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { canReadWithMemory, prepareHistory, turnDependencies } from '../src/main/domain/agent-history.ts';

const anchor = { text: '降低操作成本', page: 1 };
const permissions = { current: true, shelf: true, work: true, viewpoints: false, daily: false, inbox: false };
const turn = (overrides = {}) => ({
  id: randomUUID(),
  createdAt: '2026-12-01T00:00:00Z',
  state: 'complete',
  question: '哪个项目值得改？',
  reply: '先改第一个或第二个。[1][2]',
  sources: [],
  ...overrides,
});
const run = (history) => ({ history, item: { id: 'book' }, anchor, signal: new AbortController().signal });
const source = (number) => ({
  kind: 'project',
  number,
  title: '项目' + number,
  path: '10-Projects/' + number + '/设计.md',
  locator: 'L10-L15',
  text: '合成项目摘录' + number,
});
const noCompression = () => assert.fail('短历史不应调用压缩模型');

test('060 AC-9 重开、再写、云端合并后仍能回读未引用的七份摘录，公开会话不携带私有资料', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'reading-agent-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createDiscussionStore(root);
  const { id } = await store.create('book', anchor);
  const sources = Array.from({ length: 9 }, (_, i) => source(i + 1));
  const first = turn({ sources: [sources[0], sources[8]], reply: '先比较第一和第九个。[1][9]' });
  const checkPublic = (value) =>
    assert.doesNotMatch(JSON.stringify(value), /localHistory|合成项目摘录[2-8]/u);
  const update = await store.update(id, (session) => session.turns.push(first), {
    turnId: first.id,
    sources,
  });
  checkPublic(update);
  const reopened = createDiscussionStore(root);
  checkPublic(await reopened.read(id));
  checkPublic(await reopened.all());
  checkPublic(await reopened.list('book'));
  await reopened.withSession(id, checkPublic);
  checkPublic(await reopened.update(id, checkPublic));
  await assert.rejects(
    reopened.update(id, () => {}, { turnId: randomUUID(), sources }),
    /无法绑定/u,
  );
  const cloud = turn({ createdAt: '2026-11-01T00:00:00Z', reply: '同步的旧回答[307]' });
  assert.equal(await reopened.mergeCloudTurn('book', id, anchor, cloud), true);
  const { turns } = await reopened.read(id);
  checkPublic(turns);
  const memory = await reopened.memory(id);
  assert.deepEqual(memory[first.id], sources);
  const history = await prepareHistory(run(turns), memory, permissions, noCompression);
  assert.equal(history.compressed, false);
  assert.match(history.context, /同步的旧回答〔旧引307〕/u);
  assert.equal(turns[0].reply, cloud.reply);
  assert.doesNotMatch(history.context, /10-Projects/u);
  assert.deepEqual(
    JSON.parse(history.recall(2)).sources,
    sources.map(({ path, ...entry }) => entry),
  );
  assert.deepEqual(history.sources(2), sources);
  assert.equal(history.recall(3), '');
  assert.deepEqual(history.sources(3), []);
  assert.doesNotMatch(history.recall(1), /合成项目摘录/u);
  assert.equal((await prepareHistory(run([cloud]), memory, permissions, noCompression)).recall(2), '');
});

test('060 AC-9/15 不持久化未引网页、跨场原话，不把临时访问延长到后续会话', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'reading-agent-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createDiscussionStore(root);
  const { id } = await store.create('book', anchor);
  const web = {
    kind: 'web',
    title: '公开资料',
    number: 1,
    text: '已引网页',
    url: 'https://example.invalid/page',
  };
  const cited = turn({ action: 'web', sources: [web], reply: '公开资料[1]' });
  const other = turn({ action: 'recall', reply: '另一场讨论' });
  const add = (row, sources) => store.update(id, (s) => s.turns.push(row), { turnId: row.id, sources });
  await add(cited, [web, { ...web, number: 2, text: '未引网页' }]);
  await add(other, [source(55)]);
  assert.deepEqual(await store.memory(id), {});
  assert.doesNotMatch(await readFile(join(root, id + '.json'), 'utf8'), /未引网页|合成项目摘录55/u);
  const history = await prepareHistory(run([cited, other]), undefined, permissions, noCompression);
  assert.match(history.context, /已引网页/u);
  assert.doesNotMatch(history.context, /另一场讨论/u);
  assert.equal(history.recall(2), '');
});

test('060 AC-10/11 先检查权限，再压缩或回读。撤权不外泄，仍获准的原摘录可以独立使用', async () => {
  const first = turn({ reply: '曾复述日记中的内容' });
  const memory = {
    [first.id]: [
      source(1),
      { ...source(2), path: 'Daily/日记.md' },
      { ...source(3), path: '00-Inbox/收件箱.md' },
      { ...source(4), path: '10-Projects/示例/观点/笔记.md' },
      { ...source(5), path: '10-Projects/示例/讨论/其他场次.md' },
      { kind: 'library', number: 6, document: 'local-only', text: '本机限定文件' },
    ],
  };
  const selection = {
    kind: 'library',
    number: 1,
    document: 'book',
    text: anchor.text,
    sourcePrefix: '相邻段落',
  };
  const request = run([
    first,
    turn({ sources: [selection], reply: '只看选区也能分析' }),
    turn({ focusDocuments: ['local-only'], reply: '不再可见的材料' }),
  ]);
  request.portable = { allowsDocument: (_, id) => id !== 'local-only' };
  const currentOff = { ...permissions, current: false };
  const visible = await prepareHistory(request, memory, currentOff, noCompression);
  assert.doesNotMatch(visible.context, /日记|合成项目摘录[2-5]|本机限定文件|相邻段落|不再可见/u);
  assert.match(visible.context, /只看选区也能分析/u);
  assert.deepEqual(visible.sources(1), [source(1)]);
  assert.equal(visible.recall(3), '');
  const revoked = await prepareHistory(request, memory, { ...currentOff, work: false }, noCompression);
  assert.equal(revoked.recall(1), '');
  assert.deepEqual(revoked.sources(1), []);
  assert.doesNotMatch(revoked.context, /合成项目摘录/u);
});

test('060 AC-11 超限只压缩一次，保留近期完整原话，按原轮号回读，更改权限后重新计算', async () => {
  const first = turn({ question: '注册要填8项', reply: '最初假设' + '长'.repeat(25_000) });
  const request = run([
    first,
    turn({ question: '我数错了，只有3项必填', reply: '这是更正，不是删减' }),
    turn({ reply: '最近的第一条' }),
    turn({ reply: '最近的第二条' }),
  ]);
  const memory = { [first.id]: [source(1)] };
  let calls = 0;
  const prepared = await prepareHistory(request, memory, permissions, async (text) => {
    calls++;
    assert.match(text, /注册要填8项.*合成项目摘录1|合成项目摘录1.*注册要填8项/u);
    assert.match(text, /我数错了，只有3项必填/u);
    assert.doesNotMatch(text, /最近的/u);
    return '读者把8项更正为3项，未改产品。';
  });
  assert.equal(calls, 1);
  assert.equal(prepared.compressed, true);
  assert.match(prepared.context, /8项更正为3项.*最近的第一条.*最近的第二条/u);
  assert.doesNotMatch(prepared.context, /最初假设/u);
  assert.equal(JSON.parse(prepared.recall(1)).reply, first.reply);
  assert.deepEqual(prepared.sources(1), [source(1)]);
  const revoked = await prepareHistory(request, memory, { ...permissions, work: false }, noCompression);
  assert.doesNotMatch(revoked.context, /最初假设|合成项目摘录1|8项更正为3项/u);
  assert.equal(revoked.recall(1), '');
});

test('060 AC-11/15 阈值按 UTF-8 计算，停止时不复用摘要、不自动重试', async () => {
  const first = turn({ reply: '短' });
  const request = run([first]);
  const small = await prepareHistory(request, {}, permissions, noCompression);
  first.reply += 'a'.repeat(72_000 - Buffer.byteLength(small.context));
  const exact = await prepareHistory(request, {}, permissions, noCompression);
  assert.equal(Buffer.byteLength(exact.context), 72_000);
  first.reply += 'a';
  const stop = new AbortController();
  request.signal = stop.signal;
  let calls = 0;
  await assert.rejects(
    prepareHistory(request, {}, permissions, async () => {
      calls++;
      stop.abort();
      return '已经停止';
    }),
    { name: 'AbortError' },
  );
  await assert.rejects(prepareHistory(request, {}, permissions, noCompression), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('060 AC-11 单轮超过压缩输入上限时兼顾各份资料和首尾条件，保留完整可回读原文', async () => {
  const first = turn({ question: '最初的条件', reply: '很长的回答'.repeat(25_000) + '结尾更正' });
  const sources = Array.from({ length: 9 }, (_, i) => ({
    ...source(i + 1),
    text: '用途' + (i + 1) + '资料'.repeat(8000) + '修改限制' + (i + 1),
  }));
  let calls = 0;
  const prepared = await prepareHistory(run([first]), { [first.id]: sources }, permissions, async (text) => {
    calls++;
    assert.ok(Buffer.byteLength(text) <= 180_000);
    assert.equal(JSON.parse(text).incomplete, true);
    assert.match(text, /最初的条件.*结尾更正/u);
    for (const { number } of sources) {
      assert.ok(text.includes('用途' + number));
      assert.ok(text.includes('修改限制' + number));
    }
    return '若要核对原话可回读第一轮。';
  });
  assert.equal(calls, 1);
  assert.equal(JSON.parse(prepared.context).incomplete, true);
  assert.deepEqual(
    JSON.parse(prepared.recall(1)).sources,
    sources.map(({ path, ...entry }) => entry),
  );
  assert.deepEqual(prepared.sources(1), sources);
});

test('060 AC-11 空摘要和超预算摘要保留回读目录、近期原话和不完整标记，不重试', async () => {
  const first = turn({ reply: '早期原话'.repeat(8000) });
  const request = run([first, turn(), turn()]);
  for (const answer of ['   ', '超长'.repeat(12_000)]) {
    let calls = 0;
    const prepared = await prepareHistory(request, undefined, permissions, async () => {
      calls++;
      return answer;
    });
    assert.equal(calls, 1);
    const data = JSON.parse(prepared.context);
    assert.deepEqual(data.summarizedRounds, [1]);
    assert.deepEqual(
      data.recent.map((row) => row.round),
      [2, 3],
    );
    assert.equal(data.incomplete, true);
    assert.equal(data.summary, undefined);
    assert.equal(JSON.parse(prepared.recall(1)).reply, first.reply);
  }
});

test('060 AC-15 中止后保留已获准摘录和完整发言人，未完成伙伴不替代已完成原话', async () => {
  const stopped = turn({
    state: 'cancelled',
    speeches: [
      { name: '博远', state: 'complete', text: '第一位伙伴的完整判断' },
      { name: '知行', state: 'cancelled', text: '中断草稿' },
    ],
  });
  const second = turn({ state: 'interrupted', reply: '未完成内容' });
  const memory = { [stopped.id]: [source(3)], [second.id]: [source(5)] };
  const history = await prepareHistory(run([stopped, second]), memory, permissions, noCompression);
  assert.match(history.recall(1), /博远.*第一位伙伴的完整判断/u);
  assert.doesNotMatch(history.context, /中断草稿|未完成内容/u);
  assert.deepEqual(history.sources(1), [source(3)]);
  assert.deepEqual(history.sources(2), [source(5)]);
});

test('060 AC-11/15 撤权屏蔽直接和间接复述的发言，仍获准的其他资料可回读，无关新轮不继承撤权', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'reading-agent-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createDiscussionStore(root);
  const { id } = await store.create('book', anchor);
  const enabled = { ...permissions, daily: true };
  const append = (row, sources, dependencies) =>
    store.update(id, (session) => session.turns.push(row), { turnId: row.id, sources, dependencies });
  const first = turn({ reply: '日记原答' });
  const entries = [1, 2].map((i) => ({ ...source(i), path: 'Daily/敏感文件名' + i + '.md' }));
  const book = { kind: 'library', number: 3, document: 'other', title: '另一书', text: '另一书原文' };
  await append(first, [...entries, book]);
  const initial = await prepareHistory(run([first]), await store.memory(id), enabled, noCompression);
  assert.deepEqual(initial.dependencies, ['daily', { document: 'other' }]);
  assert.deepEqual(turnDependencies(first, await store.memory(id), 'book', anchor), initial.dependencies);
  const second = turn({ question: '刚才说的是什么？', reply: '只看划线仍复述日记' });
  const session = await append(second, [source(9)], [...initial.dependencies, ...initial.dependencies]);
  assert.doesNotMatch(JSON.stringify(session), /dependencies|敏感文件名|合成项目摘录|另一书原文/u);
  const reopened = createDiscussionStore(root);
  const memory = await reopened.memory(id);
  assert.deepEqual(memory.dependencies, { [second.id]: initial.dependencies });
  const check = (prefs, visible = () => true) =>
    canReadWithMemory(second, memory, prefs, 'book', anchor, visible);
  assert.equal(check(enabled), true);
  assert.equal(check(permissions), false);
  assert.equal(
    check(enabled, () => false),
    false,
  );
  const revoked = await prepareHistory(run(session.turns), memory, permissions, noCompression);
  assert.doesNotMatch(revoked.context, /日记|刚才说的是什么/u);
  assert.match(revoked.context, /另一书原文|合成项目摘录9/u);
  assert.deepEqual(revoked.sources(1), [book]);
  assert.deepEqual(revoked.sources(2), [source(9)]);
  assert.deepEqual(revoked.dependencies, ['work', { document: 'other' }]);
  const third = turn({ reply: '后来的独立判断' });
  const current = await append(third, [], revoked.dependencies);
  const fresh = await prepareHistory(run(current.turns), await store.memory(id), permissions, noCompression);
  assert.match(fresh.context, /后来的独立判断/u);
  assert.doesNotMatch(fresh.context, /日记/u);
});
