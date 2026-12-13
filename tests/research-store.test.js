import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createReflectionStore } from '../src/main/reflection-store.ts';

const database = () => join(mkdtempSync(join(tmpdir(), 'research-045-')), 'store.sqlite3');
const create = (sessions = [], parents = []) => ({
  type: 'create',
  title: '有退路才愿意尝试吗？',
  sessions,
  parents,
});
const finding = {
  hypothesis: '研究私有猜想',
  alternative: '研究私有另解',
  challenge: '研究私有反例',
  gap: '研究私有缺口',
  progress: '研究私有进展',
  followUp: '研究私有追问？',
  citations: [1],
};
const review = (session = randomUUID()) => ({
  id: randomUUID(),
  createdAt: new Date().toISOString(),
  prompt: '回看选择',
  reply: '问川的回应 [1]。',
  sources: [{ session, title: '古画', round: 1, number: 1, date: '2024-10-02' }],
  state: 'complete',
});
const begin = (s, questionId = s.change(create()).questions[0].id) => {
  s.research({ type: 'begin', questionId });
  return { revision: 1, questionId, questionVersion: 1, finding };
};
function decision(questionId, revision, reviewId, choice) {
  return { type: 'decide', questionId, revision, reviewId, choice, reason: '研究私有理由' };
}

test('045 AC-1 旧库迁移，回退读取不改变旧记录格式，重启后按当时的问法继续', () => {
  const file = database(),
    db = new DatabaseSync(file);
  const questionId = randomUUID();
  const legacy = {
    id: questionId,
    title: '退路',
    versions: ['退路'],
    parents: [],
    parentVersions: [],
    related: [],
    sessions: [],
    invalid: [],
  };
  db.exec(`CREATE TABLE header(id INTEGER PRIMARY KEY,data TEXT NOT NULL) STRICT;
    INSERT INTO header VALUES(1,'{"revision":0,"settings":{"questions":false,"reviews":false},"marks":[],"removed":[]}');
    CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id)) STRICT;
    CREATE TABLE receipts(path TEXT PRIMARY KEY,oid TEXT NOT NULL) STRICT;
    PRAGMA user_version=1;`);
  db.prepare('INSERT INTO records VALUES(?,?,?)').run('questions', questionId, JSON.stringify(legacy));
  db.close();
  let store = createReflectionStore(file);
  assert.deepEqual(store.snapshot().questions, [legacy]);
  assert.equal(store.snapshot().research, undefined);
  const input = begin(store, questionId);
  const first = review(),
    next = review();
  store.saveReview(first, input);
  store.change({ type: 'rename', id: questionId, title: '谁有退路？' });
  assert.throws(() => store.saveReview(next, { ...input, revision: 2 }), /变化/);
  store.saveReview(next, { ...input, revision: 2, questionVersion: 2 });
  const fork = store.change(create([], [questionId])).questions[0];
  const [project] = store.snapshot().research;
  assert.equal(project.revision, 3);
  assert.deepEqual(
    project.editions.map((e) => [e.questionVersion, e.reviewId, e.author]),
    [
      [1, first.id, 'discovery'],
      [2, next.id, 'discovery'],
    ],
  );
  assert.equal(
    store.snapshot().research.some((p) => p.questionId === fork.id),
    false,
  );
  store.close();
  const old = new DatabaseSync(file, { readOnly: true });
  assert.equal(old.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(old.prepare('SELECT count(*) AS n FROM records').get().n, 4);
  for (const row of old.prepare('SELECT data FROM records').all()) assert.doesNotMatch(row.data, /研究私有/u);
  old.close();
  store = createReflectionStore(file);
  assert.deepEqual(store.snapshot().research, [project]);
  store.close();
});

test('045 AC-1 不接受伪造的研究、失配的出处、重复终态或未完成研究', () => {
  const s = createReflectionStore(':memory:');
  const input = begin(s),
    first = review();
  const before = s.snapshot();
  assert.throws(() => s.research({ type: 'begin', questionId: randomUUID() }));
  assert.throws(() => s.research({ type: 'begin', questionId: input.questionId, finding }));
  assert.throws(() => s.change({ type: 'research', ...input }));
  assert.throws(() => s.saveReview({ ...first, finding }));
  assert.throws(() => s.saveReview({ ...first, research: [input] }));
  for (const state of ['cancelled', 'failed', 'streaming', 'interrupted']) {
    assert.throws(() => s.saveReview({ ...first, state }, input));
  }
  for (const bad of [
    { citations: [] },
    { citations: [2] },
    { citations: [1, 1] },
    { hypothesis: ' ' },
    { gap: 'x'.repeat(1201) },
    { author: 'reader' },
    { questionVersion: 1 },
    { raw: 'unverified' },
  ])
    assert.throws(() => s.saveReview(first, { ...input, finding: { ...finding, ...bad } }));
  assert.deepEqual(s.snapshot(), before);
  s.saveReview({ ...first, state: 'streaming' });
  const completed = s.saveReview(first, input);
  assert.throws(() => s.saveReview(first, { ...input, revision: 2 }));
  assert.throws(() => s.saveReview(review(), input));
  assert.deepEqual(s.research({ type: 'begin', questionId: input.questionId }), completed);
  assert.deepEqual(s.snapshot(), completed);
  s.close();
});

test('045 AC-1 回顾终态和研究记录原子落盘，写入失败没有半版研究', () => {
  const file = database(),
    s = createReflectionStore(file);
  const input = begin(s),
    first = review();
  s.saveReview({ ...first, state: 'streaming' });
  const before = s.snapshot();
  const fault = new DatabaseSync(file);
  fault.exec(
    "CREATE TRIGGER test_failure BEFORE UPDATE ON research_projects BEGIN SELECT RAISE(ABORT,'disk error'); END",
  );
  fault.close();
  assert.throws(() => s.saveReview(first, input), /disk error/);
  assert.deepEqual(s.snapshot(), before);
  s.close();
  const reopened = createReflectionStore(file);
  assert.equal(reopened.snapshot().reviews[0].state, 'interrupted');
  assert.deepEqual(reopened.snapshot().research, before.research);
  reopened.close();
});

test('045 AC-2 决定由读者触发，保留原先否定。暂停和归档停写，旧决定不能覆盖关闭', () => {
  const s = createReflectionStore(':memory:');
  const input = begin(s),
    first = review(),
    { questionId } = input;
  s.saveReview(first, input);
  const decide = (revision, choice) => decision(questionId, revision, first.id, choice);
  const status = (revision, status) => s.research({ type: 'status', questionId, revision, status });
  s.research(decide(2, 'reject'));
  assert.throws(() => s.research(decide(2, 'accept')));
  assert.throws(() => s.research({ ...decide(3, 'accept'), reviewId: randomUUID() }));
  assert.throws(() => s.research({ ...decide(3, 'close'), createdAt: new Date().toISOString() }));
  assert.throws(() => s.research({ ...decide(3, 'close'), reason: 'x'.repeat(801) }));
  status(3, 'paused');
  assert.throws(() => s.research(decide(4, 'accept')));
  assert.throws(() => s.saveReview(review(), { ...input, revision: 4 }));
  status(4, 'archived');
  assert.throws(() => s.saveReview(review(), { ...input, revision: 5 }));
  status(5, 'waiting');
  s.saveReview(review(), { ...input, revision: 6 });
  const [project] = s.snapshot().research;
  assert.equal(project.status, 'waiting');
  assert.deepEqual(
    project.decisions.map((d) => d.choice),
    ['reject'],
  );
  const accepted = s.research(decide(7, 'accept')).research[0];
  assert.equal(accepted.status, 'settled');
  s.research(decide(8, 'close'));
  assert.throws(() => s.research(decide(9, 'accept')), /关闭/);
  const history = s.snapshot().research[0].decisions;
  assert.deepEqual(
    history.map((d) => d.choice),
    ['reject', 'accept', 'close'],
  );
  assert.ok(history.every((d) => Number.isFinite(Date.parse(d.createdAt)) && d.reason === '研究私有理由'));
  s.close();
});

test('045 AC-6 问题和回顾同步都开启，模拟接收端拿不到研究草稿、决定和假设', async () => {
  const sent = [];
  const s = createReflectionStore(':memory:', {
    async publishReflection({ path, content, allowed }) {
      assert.equal(await allowed(), true);
      sent.push({ path, content });
      return 'a'.repeat(40);
    },
  });
  const input = begin(s),
    first = review();
  s.saveReview(first, input);
  s.research(decision(input.questionId, 2, first.id, 'reject'));
  s.change({ type: 'settings', questions: true, reviews: true });
  const preview = s.preview();
  await s.publish(async () => true, preview.token);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent, preview.files);
  assert.doesNotMatch(JSON.stringify(sent), /研究私有|research|hypothesis|reject|discovery/u);
  s.close();
});

test('045 AC-6 待删除时失效，取消恢复。移除原话默认保留历史并标失效，仅明选的研究内容被清理', async () => {
  for (const mode of ['invalidate', 'review', 'question']) {
    const file = database(),
      source = randomUUID(),
      first = review(source);
    let s = createReflectionStore(file);
    const q = s.change(create(mode === 'question' ? [source] : [])).questions[0];
    const input = begin(s, q.id);
    s.saveReview(first, input);
    s.research(decision(q.id, 2, first.id, 'reject'));
    const impact = s.impact(source);
    assert.equal(impact.reviews[0].researchTitle, q.title);
    if (mode === 'question') assert.equal(impact.questions[0].research, true);
    const selected = {
      questions: mode === 'question' ? [q.id] : [],
      reviews: mode === 'review' ? [first.id] : [],
      token: impact.token,
    };
    s.validateForget(source, selected);
    assert.deepEqual(s.snapshot().reviews[0].invalid, [source]);
    assert.equal(s.snapshot().research[0].status, 'paused');
    assert.throws(() => s.research(decision(q.id, 3, first.id, 'accept')), /正在删除/);
    assert.throws(() => s.saveReview(review(), { ...input, revision: 3 }), /正在删除/);
    s.cancelForget(source);
    assert.deepEqual(s.snapshot().reviews[0].invalid, []);
    assert.equal(s.snapshot().research[0].status, 'waiting');
    s.validateForget(source, { ...selected, token: s.impact(source).token });
    s.close();
    s = createReflectionStore(file);
    assert.deepEqual(s.snapshot().reviews[0].invalid, [source]);
    await s.recoverDeletions(async () => true);
    if (mode !== 'question') assert.equal(s.snapshot().research[0].status, 'paused');
    if (mode === 'invalidate') {
      assert.deepEqual(s.snapshot().reviews[0].invalid, [source]);
      assert.equal(s.snapshot().research[0].decisions[0].choice, 'reject');
      s.research({ type: 'status', questionId: q.id, revision: 4, status: 'waiting' });
      assert.throws(() => s.research(decision(q.id, 5, first.id, 'accept')), /失效/);
    } else if (mode === 'review') {
      assert.deepEqual(s.snapshot().research[0].editions, []);
      assert.deepEqual(s.snapshot().research[0].decisions, []);
    } else assert.equal(s.snapshot().research, undefined);
    s.close();
  }
});

test('045 AC-2/6 清理关闭的旧版后不退回旧方向。归档状态和已由读者更正的决定保持原样', () => {
  for (const mode of ['paused', 'archived', 'settled']) {
    const s = createReflectionStore(':memory:');
    const source = randomUUID(),
      first = review(source),
      next = review(),
      input = begin(s);
    s.saveReview(first, input);
    s.research(decision(input.questionId, 2, first.id, mode === 'settled' ? 'reject' : 'close'));
    s.saveReview(next, { ...input, revision: 3 });
    if (mode === 'settled') s.research(decision(input.questionId, 4, first.id, 'accept'));
    if (mode === 'archived')
      s.research({ type: 'status', questionId: input.questionId, revision: 4, status: 'archived' });
    const selected = { questions: [], reviews: [first.id], token: s.impact(source).token };
    s.validateForget(source, selected);
    const [project] = s.forget(source, selected).research;
    assert.equal(project.status, mode);
    assert.deepEqual(
      project.editions.map((e) => e.reviewId),
      [next.id],
    );
    assert.deepEqual(project.decisions, []);
    s.close();
  }
});
