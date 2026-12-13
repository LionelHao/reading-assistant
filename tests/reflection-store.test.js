import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createReflectionStore } from '../src/main/reflection-store.ts';
import { createGitHubPublisher, blobSha } from '../src/main/github-publisher.js';
import { changeRecords } from '../src/main/domain/reflection-records.ts';

const session = randomUUID(),
  other = randomUUID();
const database = () => join(mkdtempSync(join(tmpdir(), 'reflection-037-')), 'private', 'reader.sqlite3');
const source = (id = session, n = 1) => ({
  session: id,
  title: '画廊日记',
  date: '2023-09-07',
  round: 1,
  number: n,
  path: '20-Areas/阅读/书籍/画廊日记-abcdef012345/讨论/' + id + '/第0001轮.md',
  version: 'abcdef012345',
  oid: 'a'.repeat(40),
  sha: 'b'.repeat(40),
  locator: 'L15-L23',
});
const review = (fields = {}) => ({
  id: randomUUID(),
  createdAt: '2026-12-12T00:00:00.000Z',
  prompt: '这些年我怎么读画？',
  reply: '**问川**\n\n画前的原话[1]。',
  sources: [source()],
  state: 'complete',
  ...fields,
});
const create = (title, sessions = [], parents = []) => ({ type: 'create', title, sessions, parents });
const settings = (questions, reviews) => ({ type: 'settings', questions, reviews });
const yes = async () => true;

test('037 AC-7 内存对照，分叉冻结父问题的当时版本，两支分别发展后合并不带入来源或猜想', () => {
  let state = {
    questions: [],
    reviews: [],
    marks: [],
    removed: [],
    settings: { questions: false, reviews: false },
    revision: 0,
  };
  const apply = (command) => {
    state = changeRecords(state, command, randomUUID);
    return state.questions[0];
  };
  const root = apply(create('怎样独立判断？', [session]));
  const a = apply(create('孩子何时先听到答案？', [], [root.id]));
  apply({ type: 'rename', id: root.id, title: '谁该先开口？' });
  const b = apply(create('负责人何时发言？', [other], [root.id]));
  assert.deepEqual(a.parentVersions, [1]);
  assert.deepEqual(b.parentVersions, [2]);
  const joined = apply(create('如何给不同判断留出空间？', [], [a.id, b.id]));
  apply({ type: 'rename', id: b.id, title: '会上能否先听新人？' });
  assert.deepEqual(joined.parents, [a.id, b.id]);
  assert.deepEqual(joined.parentVersions, [1, 1]);
  assert.deepEqual(joined.sessions, []);
  assert.deepEqual(a.sessions, []);
  assert.deepEqual(state.questions.find((q) => q.id === b.id).versions, [b.title, '会上能否先听新人？']);
  assert.deepEqual(state.questions.find((q) => q.id === root.id).versions, [root.title, '谁该先开口？']);
});

test('037 AC-7/8 重启保留问题、解除的关联、标记和中断状态，新版数据库拒绝降级覆盖', () => {
  const path = database();
  let s = createReflectionStore(path);
  assert.deepEqual(s.snapshot().settings, { questions: false, reviews: false });
  const a = s.change(create('谁来开口？', [session])).questions[0].id;
  const b = s.change(create('看画呢？', [], [a])).questions[0].id;
  const relate = { type: 'relate', id: a, other: b, linked: true };
  assert.deepEqual(
    s.change(relate).questions.map((q) => q.related),
    [[a], [b]],
  );
  s.change({ ...relate, linked: false });
  s.change({ type: 'sources', id: a, sessions: [other] });
  s.change({ type: 'mark', session, marked: true });
  const started = review({ state: 'streaming' });
  s.saveReview(started);
  s.close();
  assert.equal(statSync(path).mode & 0o777, 0o600);
  s = createReflectionStore(path);
  assert.deepEqual(
    s.snapshot().questions.map((q) => q.related),
    [[], []],
  );
  assert.deepEqual(
    s.snapshot().questions.map((q) => q.sessions),
    [[], [other]],
  );
  assert.deepEqual(s.snapshot().marks, [session]);
  assert.equal(s.snapshot().reviews[0].state, 'interrupted');
  assert.equal(s.snapshot().reviews[0].reply, started.reply);
  assert.throws(() => s.saveReview({ ...started, state: 'complete' }));
  s.close();
  const db = new DatabaseSync(path);
  db.exec('PRAGMA user_version=20');
  db.close();
  assert.throws(() => createReflectionStore(path), /版本/);
  const check = new DatabaseSync(path, { readOnly: true });
  assert.equal(check.prepare('PRAGMA user_version').get().user_version, 20);
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM records').get().n, 3);
  check.close();
});

test('037 AC-8 影响确认绑定最新记录、会话与子集，默认仅失效，不重新授权、外发或恢复', () => {
  const path = database();
  let s = createReflectionStore(path);
  const first = review();
  s.saveReview(first);
  const child = review({ parentId: first.id, sources: [source(other)] });
  s.saveReview(child);
  const question = s.change(create('什么改变了判断？', [session])).questions[0];
  s.change({ type: 'mark', session, marked: true });
  const before = s.impact(session);
  assert.ok(before.marked);
  assert.deepEqual(
    before.questions.map((q) => q.id),
    [question.id],
  );
  assert.deepEqual(
    before.reviews.map((r) => r.id),
    [child.id, first.id],
  );
  const choice = { token: before.token, questions: [], reviews: [] };
  s.change(settings(true, true));
  assert.throws(() => s.forget(session, choice));
  choice.token = s.impact(session).token;
  assert.throws(() => s.validateForget(other, choice));
  assert.throws(() => s.validateForget(session, { ...choice, questions: [randomUUID()] }));
  assert.ok(s.validateForget(session, choice));
  assert.throws(() => s.forget(session, { ...choice, reviews: [first.id] }));
  assert.equal(s.isRemoved(session), true);
  assert.equal(s.snapshot().questions.length, 1);
  s.forget(session, choice);
  assert.throws(() => s.forget(session, choice));
  s.close();
  s = createReflectionStore(path);
  const { reviews, questions, marks } = s.snapshot();
  assert.deepEqual(
    reviews.map((r) => r.invalid),
    [[session], [session]],
  );
  assert.deepEqual(questions[0].invalid, [session]);
  assert.deepEqual(marks, []);
  assert.deepEqual(s.removedSessions(), [session]);
  assert.equal(s.isRemoved(other), false);
  assert.throws(() => s.change(create('新的归类', [session])));
  assert.throws(() => s.change({ type: 'mark', session, marked: true }));
  assert.throws(() => s.saveReview(review()));
  assert.throws(() => s.saveReview(review({ sources: [source(other)], parentId: child.id })));
  s.change({ type: 'sources', id: question.id, sessions: [] });
  assert.deepEqual(s.preview().files, []);
  s.close();
});

test('037 AC-8 预检期间阻断引用与写入，失败释放，其他问题的修改不影响已确认的范围', () => {
  const s = createReflectionStore(':memory:');
  const active = review({ state: 'streaming' });
  s.saveReview(active);
  const plan = () => ({ token: s.impact(session).token, questions: [], reviews: [] });
  assert.throws(() => s.validateForget(session, plan()), /先停止本次回顾/u);
  assert.equal(s.isRemoved(session), false);
  s.saveReview({ ...active, state: 'cancelled' });
  const proposal = plan();
  s.validateForget(session, proposal);
  assert.throws(() => s.saveReview(review()), /正在删除/u);
  assert.throws(() => s.change(create('受影响的问题', [session])), /正在删除/u);
  assert.deepEqual(s.hints(), { marks: [], removed: [session] });
  s.cancelForget(session);
  assert.equal(s.isRemoved(session), false);
  assert.throws(() => s.forget(session, proposal));
  const confirmed = plan();
  s.validateForget(session, confirmed);
  s.impact(other);
  s.change(create('未选分支', [other]));
  s.forget(session, confirmed);
  assert.deepEqual(s.snapshot().questions[0].sessions, [other]);
  assert.deepEqual(s.snapshot().reviews[0].invalid, [session]);
  s.close();
});

test('037 AC-8 日常读取提示与删除状态无需访问回顾正文', () => {
  const db = database(),
    s = createReflectionStore(db);
  s.saveReview(review());
  s.change({ type: 'mark', session, marked: true });
  const broken = new DatabaseSync(db);
  broken.exec("UPDATE records SET data='corrupt' WHERE kind='reviews'");
  broken.close();
  assert.deepEqual(s.hints(), { marks: [session], removed: [] });
  assert.equal(s.isRemoved(session), false);
  assert.deepEqual(s.removedSessions(), []);
  assert.throws(() => s.snapshot(), /损坏/u);
  s.close();
});

test('037 AC-8 仅清理明确选择的成果，其他分支及独立回顾保留，拒绝越界引用', () => {
  const s = createReflectionStore(':memory:');
  const a = s.change(create('原来的问题', [session])).questions[0].id;
  const b = s.change(create('独立分支', [other], [a])).questions[0].id;
  s.change({ type: 'relate', id: a, other: b, linked: true });
  const first = review({ sources: [source(), source(other, 2)] });
  const unrelated = review({ sources: [source(other)] });
  s.saveReview(first);
  s.saveReview(unrelated);
  const { token } = s.impact(session);
  assert.throws(() => s.forget(session, { token, questions: [b], reviews: [unrelated.id] }));
  const saved = s.forget(session, { token, questions: [a], reviews: [first.id] });
  assert.deepEqual(
    saved.questions.map((q) => q.id),
    [b],
  );
  assert.deepEqual(saved.questions[0].related, []);
  assert.deepEqual(saved.questions[0].parents, [a]);
  assert.deepEqual(
    saved.reviews.map((r) => r.id),
    [unrelated.id],
  );
  assert.deepEqual(saved.reviews[0].invalid, []);
  s.close();
});

test('037 AC-7/8 拒绝伪造状态、重复编号和未知字段，回顾只能追加，原话不能作为额外字段保存', () => {
  const s = createReflectionStore(':memory:');
  for (const command of [
    create('  '),
    create('同一场', [session, session]),
    create('不存在的分支', [], [session]),
    { ...create('x'), accepted: true },
    { ...settings(false, true), sync: true },
  ]) {
    assert.throws(() => s.change(command));
  }
  for (const item of [
    review({ invalid: [] }),
    review({ state: 'ok' }),
    review({ parentId: session }),
    review({ sources: [source(), source(other)] }),
    review({ sources: [{ ...source(), session: other }] }),
    review({ sources: [{ ...source(), original: '隐藏内容' }] }),
    review({ sources: Array.from({ length: 4 }, (_, i) => source(randomUUID(), i + 1)) }),
  ])
    assert.throws(() => s.saveReview(item));
  const r = review({ state: 'streaming', reply: '第一段' });
  s.saveReview(r);
  assert.throws(() => s.saveReview({ ...r, reply: '截断' }));
  assert.throws(() => s.saveReview({ ...r, sources: [source(other)] }));
  s.saveReview({ ...r, reply: '第一段\n第二段', state: 'complete' });
  assert.throws(() => s.saveReview(r));
  s.close();
});

function receiver() {
  const repository = 'example/synthetic-only',
    root = 'repos/' + repository;
  const files = new Map(),
    writes = [];
  let sha = 'a'.repeat(40);
  const api = async (args, body) => {
    const [path] = args;
    if (path === root)
      return { full_name: repository, private: true, default_branch: 'main', permissions: { push: true } };
    if (path === root + '/branches/main') return { commit: { sha }, protected: false };
    if (path === root + '/git/trees/' + sha + '?recursive=1')
      return { tree: [...files].map(([path, sha]) => ({ path, sha, type: 'blob' })), truncated: false };
    assert.equal(path, 'graphql');
    const { fileChanges, expectedHeadOid } = body.variables.input;
    assert.equal(expectedHeadOid, sha);
    assert.equal(fileChanges.additions.length, 1);
    assert.ok(!fileChanges.deletions);
    const [file] = fileChanges.additions;
    const bytes = Buffer.from(file.contents, 'base64');
    files.set(file.path, blobSha(bytes));
    writes.push({ path: file.path, content: bytes.toString('utf8') });
    sha = String(writes.length).padStart(40, '0');
    return { data: { createCommitOnBranch: { commit: { oid: sha } } } };
  };
  return { files, writes, publisher: createGitHubPublisher({ api, repository, verifyRules: false }) };
}

test('037 AC-9 默认无发送，按类预览和发送的实际字节一致，旧权限、凭据及冲突均不覆盖', async () => {
  const db = database(),
    remote = receiver();
  let s = createReflectionStore(db, remote.publisher);
  s.saveReview(review());
  const q = s.change(create('谁来开口？', [session])).questions[0];
  s.change({ type: 'mark', session, marked: true });
  await s.publish(yes, s.preview().token);
  assert.deepEqual(remote.writes, []);
  s.change(settings(true, false));
  const plan = s.preview();
  assert.equal(plan.files.length, 1);
  assert.match(plan.files[0].path, /长期问题/);
  assert.doesNotMatch(plan.files[0].content, /画前的原话|画廊日记|session|marks/u);
  assert.ok(!plan.files[0].content.includes(session));
  await s.publish(yes, plan.token);
  assert.deepEqual(remote.writes, plan.files);
  await assert.rejects(s.publish(yes, plan.token));
  s.close();
  s = createReflectionStore(db, remote.publisher);
  assert.equal(remote.writes.length, 1);
  await s.publish(yes, s.preview().token);
  assert.equal(remote.writes.length, 1);
  s.change({ type: 'rename', id: q.id, title: '什么时候开口？' });
  await s.publish(yes, s.preview().token);
  assert.deepEqual(JSON.parse(remote.writes[1].content).versions, ['谁来开口？', '什么时候开口？']);
  remote.files.set(plan.files[0].path, 'f'.repeat(40));
  s.change({ type: 'rename', id: q.id, title: '不能覆盖远端' });
  await assert.rejects(s.publish(yes, s.preview().token), /远端版本/);
  assert.equal(remote.writes.length, 2);
  s.change(settings(false, true));
  const reviews = s.preview();
  await s.publish(yes, reviews.token);
  assert.deepEqual(remote.writes.slice(2), reviews.files);
  assert.match(remote.writes[2].path, /思想回顾/);
  assert.match(remote.writes[2].content, /画前的原话/);
  assert.doesNotMatch(remote.writes[2].content, /不能覆盖远端|\.md|versions/u);
  s.saveReview(review({ reply: '示例\nMODEL_API_KEY=abcdefghij0123456789' }));
  await assert.rejects(s.publish(yes, s.preview().token), /疑似凭据/);
  assert.equal(remote.writes.length, 3);
  s.close();
});

test('037 AC-9 撤权、预览后修改、接收方发起前禁用同步均不发送', async () => {
  const { publisher, writes } = receiver(),
    s = createReflectionStore(':memory:', publisher);
  s.saveReview(review());
  s.change(settings(false, true));
  const plan = s.preview();
  s.change(settings(true, false));
  await assert.rejects(s.publish(yes, plan.token));
  s.change(settings(false, true));
  const token = s.preview().token;
  await s.publish(async (sources) => {
    assert.deepEqual(sources, [source()]);
    return false;
  }, token);
  let checks = 0;
  await assert.rejects(
    s.publish(async () => {
      if (++checks === 3) s.change(settings(false, false));
      return true;
    }, s.preview().token),
  );
  assert.deepEqual(writes, []);
  s.close();
});

test('037 AC-8 重启核实原讨论再处理已确认的清理，不保存授权令牌，不自动发布', async () => {
  for (const removed of [true, false]) {
    const path = database(),
      remote = receiver();
    let s = createReflectionStore(path, remote.publisher);
    const first = review();
    s.saveReview(first);
    s.change(create('独立保留的成果', [session]));
    s.change(settings(true, true));
    const choice = { token: s.impact(session).token, questions: [], reviews: [first.id] };
    s.validateForget(session, choice);
    s.close();
    const db = new DatabaseSync(path, { readOnly: true });
    const row = db.prepare('SELECT selection FROM pending_deletions').get();
    assert.deepEqual(JSON.parse(row.selection), { session, questions: [], reviews: [first.id] });
    db.close();
    s = createReflectionStore(path, remote.publisher);
    assert.equal(s.isRemoved(session), true);
    await assert.rejects(s.publish(yes, s.preview().token));
    assert.throws(() => s.forget(session, choice));
    await assert.rejects(
      s.recoverDeletions(async () => {
        throw Error('原始状态不可用');
      }),
    );
    assert.equal(s.isRemoved(session), true);
    await s.recoverDeletions(async (key) => {
      assert.equal(key, session);
      return removed;
    });
    assert.equal(s.isRemoved(session), removed);
    assert.equal(s.snapshot().reviews.length, removed ? 0 : 1);
    assert.deepEqual(s.snapshot().questions[0].invalid, removed ? [session] : []);
    s.close();
    s = createReflectionStore(path, remote.publisher);
    await s.recoverDeletions(async () => assert.fail('已经处理，不得再次执行'));
    assert.equal(s.isRemoved(session), removed);
    assert.deepEqual(remote.writes, []);
    s.close();
  }
});

test('037 AC-8 SQLite 写入中断时整体回滚，核对原件已删除后才恢复本机清理', async () => {
  const path = database();
  let s = createReflectionStore(path);
  const q = s.change(create('清理前的成果', [session])).questions[0];
  const choice = { token: s.impact(session).token, questions: [q.id], reviews: [] };
  s.validateForget(session, choice);
  const fault = new DatabaseSync(path);
  fault.exec(
    "CREATE TRIGGER pause_remove BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT, 'simulate interruption'); END",
  );
  assert.throws(() => s.forget(session, choice), /simulate interruption/u);
  s.cancelForget(session);
  assert.equal(s.snapshot().questions[0].title, q.title);
  assert.equal(s.isRemoved(session), true);
  fault.exec('DROP TRIGGER pause_remove');
  fault.close();
  s.close();
  s = createReflectionStore(path);
  await s.recoverDeletions(yes);
  assert.equal(s.isRemoved(session), true);
  assert.deepEqual(s.snapshot().questions, []);
  s.close();
});
