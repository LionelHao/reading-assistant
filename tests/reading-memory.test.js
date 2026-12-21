import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createReadingMemory } from '../src/main/application/reading-memory.ts';
import { speechTranscript } from '../src/main/domain/companions.ts';

const permissions = { current: true, shelf: true, work: true, viewpoints: true, daily: true, inbox: true };
const current = { id: randomUUID(), document: 'a'.repeat(64), anchor: { text: '', page: null } };
const book = { id: 'b'.repeat(64), title: '旧书' };
const hash = (text) =>
  createHash('sha1')
    .update('blob ' + Buffer.byteLength(text) + '\0')
    .update(text)
    .digest('hex');

function turn(question, answer = '你关掉读书榜，还写了封信。') {
  const speeches = [{ name: '明辨', partnerId: 'mingbian', phase: 'first', text: answer, state: 'complete' }];
  return {
    id: randomUUID(),
    question,
    speeches,
    state: 'complete',
    reply: speechTranscript(speeches),
    createdAt: '2024-03-01T12:00:00Z',
    sources: [],
  };
}

const past = (...turns) => ({ id: randomUUID(), document: book.id, turns });
function fixture(sessions, archive) {
  const excluded = new Set();
  const memories = new Map();
  const reads = [];
  const controller = new AbortController();
  const store = {
    all: async () => sessions,
    read: async (id) => sessions.find((s) => s.id === id),
    memory: async (id) => {
      reads.push(id);
      return memories.get(id);
    },
  };
  const ports = {
    store,
    archive,
    library: {
      list: async () => ({ items: [book] }),
      info: async (id) => (id === book.id ? book : undefined),
    },
    removed: async (id) => excluded.has(id),
    visible: (_, id) => !excluded.has(id),
    hash,
  };
  const memory = createReadingMemory(ports);
  const search = (query, scope = permissions, previous) =>
    memory.search({ session: current, query, permissions: scope, signal: controller.signal }, previous);
  const valid = (source, scope = permissions) =>
    memory.valid(source, current.document, scope, controller.signal);
  return { controller, excluded, memories, ports, reads, search, valid };
}

test('089 AC-3 本地未提炼旧讨论保留原话、参与者和更正，跳过本场及无关材料', async () => {
  const prior = past(
    turn('我打算关掉读书榜。'),
    turn('无关内容', '其他回答'),
    turn('更正，我其实关了另一个功能。', '那以前的假设得重想。'),
  );
  const f = fixture([{ ...current, turns: [turn('关掉读书榜')] }, past(turn('没有关系', '无需回忆')), prior]);
  const result = await f.search('读书榜');
  assert.deepEqual(f.reads, [prior.id]);
  assert.deepEqual(
    result.map((s) => s.memory),
    [1, 3].map((round) => ({ session: prior.id, round })),
  );
  assert.equal(result[0].path, 'local-discussion/' + prior.id + '/' + prior.turns[0].id);
  assert.match(result[0].title, /旧书.*2024-03-01.*第 1 轮/u);
  assert.match(result[0].text, /读者：我打算关掉读书榜。\n明辨：你关掉读书榜/u);
  assert.match(result[1].text, /更正/u);
  assert.equal(await f.valid(result[0]), true);
  assert.equal(await f.valid({ ...result[0], text: '伪造' }), false);
  f.excluded.add(prior.document);
  assert.equal(await f.valid(result[0]), false);
  f.excluded.clear();
  prior.turns[0].question += '改口';
  assert.equal(await f.valid(result[0]), false);
  f.excluded.add(prior.id);
  assert.equal(await f.valid(result[1]), false);
  assert.deepEqual(await f.search('读书榜'), []);
});

test('089 AC-3 不能通过旧讨论和私有历史取回撤权、嵌套回看、未完成和不可信的发言', async () => {
  const records = Array.from({ length: 8 }, () => past(turn('作品评价')));
  records[0].turns[0].truncated = true;
  records[1].turns[0].state = 'cancelled';
  records[2].turns[0].reply = '发言人和内容对不上。';
  records[3].turns[0].action = 'recall';
  records[4].turns[0].sources = [
    { kind: 'project', path: 'local-discussion/old/round', memory: { session: 'old', round: 1 } },
  ];
  records[5].turns[0].sources = [{ kind: 'library', document: 'retired' }];
  const f = fixture(records);
  f.excluded.add('retired');
  f.memories.set(records[6].id, { dependencies: { [records[6].turns[0].id]: [{ memory: 'old' }] } });
  f.memories.set(records[7].id, { [records[7].turns[0].id]: [{ kind: 'project', path: 'Daily/a.md' }] });
  const all = await f.search('作品评价');
  assert.deepEqual(
    all.map((s) => s.memory.session),
    [records[7].id],
  );
  const narrowed = { ...permissions, daily: false };
  assert.deepEqual(await f.search('作品评价', narrowed), []);
  assert.equal(await f.valid(all[0], narrowed), false);
  records[7].turns.push({ ...turn('更正，我说错了。'), action: 'recall' });
  assert.deepEqual(await f.search('作品评价'), []);
});

test('089 AC-3 三场、每场三轮在多次查阅间共用，长文只取匹配处，旧引文不会成为本轮引用', async () => {
  const sessions = Array.from({ length: 5 }, () =>
    past(...Array.from({ length: 5 }, () => turn('探索', '长'.repeat(5000) + '门票[3]'))),
  );
  const f = fixture(sessions);
  const hits = await f.search('门票');
  assert.equal(new Set(hits.map((s) => s.memory.session)).size, 3);
  assert.equal(hits.length, 9);
  assert.ok(hits.every((s) => s.text.length < 1650 && s.text.includes('门票〔旧引3〕')));
  assert.ok(await f.valid(hits[0]));
  assert.deepEqual(await f.search('探索', permissions, hits), []);
});

function snapshot() {
  const id = randomUUID();
  const original =
    '# 阅读讨论\n\n## 第 1 轮\n\n### 提问\n\n旧文档中为什么要看展签？\n\n### 回复（complete）\n\n你担心先入为主。';
  const row = {
    date: '2024-01-02',
    path: '20-Areas/阅读/书籍/旧画册-cccccccccccc/讨论/' + id + '/第0001轮.md',
    sha: 'f'.repeat(40),
    oid: hash(original),
    locator: 'L15-L23',
    matched: true,
    standalone: true,
  };
  const archive = {
    connected: () => true,
    recall: async (_query, _current, _explicit, paths) => (paths ? [{ ...row, original }] : [row]),
    verifyReview: async ([source]) => source.path === row.path && source.oid === row.oid,
  };
  return { id, row, archive };
}

test('089 AC-3 归档独有的来源先核实版本和原件，再用本机索引复核，拒绝改写及失效内容', async () => {
  const { id, archive, row } = snapshot();
  const f = fixture([], archive);
  const [hit] = await f.search('展签');
  assert.equal(hit.memory.session, id);
  assert.match(hit.text, /旧文档中为什么要看展签/u);
  assert.match(hit.url, /#L15-L23$/u);
  archive.recall = async () => assert.fail('复核已读材料时不应重新查询原话');
  assert.equal(await f.valid(hit), true);
  for (const field of ['url', 'title', 'locator', 'text'])
    assert.equal(await f.valid({ ...hit, [field]: '改写' }), false);
  archive.connected = () => false;
  assert.equal(await f.valid(hit), false);
  archive.connected = () => true;
  f.excluded.add(id);
  assert.equal(await f.valid(hit), false);
  f.excluded.clear();
  row.oid = '0'.repeat(40);
  assert.equal(await f.valid(hit), false);
  archive.recall = async (_, __, ___, paths) => (paths ? [{ ...row, original: '伪造' }] : [row]);
  assert.deepEqual(await f.search('展签'), []);
});

test('089 AC-3 本地失效不从镜像绕过，索引损坏仍可本机查阅，取消会立即停止', async () => {
  const { id, archive } = snapshot();
  const original = { ...past(turn('展签')), id };
  const f = fixture([original], archive);
  f.excluded.add(original.id);
  assert.deepEqual(await f.search('展签'), []);
  f.excluded.clear();
  archive.recall = async () => {
    throw new Error('镜像不可用');
  };
  assert.equal((await f.search('展签')).length, 1);
  archive.recall = async () => {
    f.controller.abort();
    return [];
  };
  await assert.rejects(f.search('展签'), { name: 'AbortError' });
});

test('089 AC-3 镜像词义命中复用经核实的本机原件，同一场只计一次，不用只为上下文推荐的邻轮', async () => {
  const { id, archive, row } = snapshot();
  const known = { ...past(turn('我曾经问过什么？'), turn('一个无关的问题。')), id };
  const f = fixture([known], archive);
  const originalPath = row.path;
  const neighbor = { ...row, path: originalPath.replace('0001', '0002'), matched: false };
  archive.recall = async () => [row, neighbor];
  const calls = [];
  f.ports.matches = (session, round, path, oid) => {
    calls.push([session.id, round, path, oid]);
    return true;
  };
  const hits = await f.search('外界评价');
  assert.deepEqual(calls, [[id, 1, originalPath, row.oid]]);
  assert.deepEqual(
    hits.map((r) => r.memory),
    [{ session: id, round: 1 }],
  );
  assert.equal(hits[0].document, book.id);
  f.ports.matches = () => false;
  assert.deepEqual(await f.search('外界评价'), []);
});

test('089 AC-3 旧讨论补到本机时，原先仅靠归档独立核实的片段停止复用', async () => {
  const { id, archive } = snapshot();
  const records = [];
  const f = fixture(records, archive);
  const [hit] = await f.search('展签');
  assert.equal(await f.valid(hit), true);
  records.push({ ...past(turn('新版本')), id });
  assert.equal(await f.valid(hit), false);
});
