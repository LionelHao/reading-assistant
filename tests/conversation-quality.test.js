import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDiscussionQuality } from '../src/main/application/discussion-quality.ts';
import { parseQualityLog } from '../src/main/application/quality-log.ts';
import { createWritingService } from '../src/main/application/writing-service.ts';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createQualityFiles } from '../src/main/infrastructure/discussion-quality.ts';
import { openWritingDatabase } from '../src/main/infrastructure/writing-database.ts';

const save = (revision, target, changes = {}) => ({
  type: 'save',
  revision,
  target,
  rating: '部分有用',
  reasons: [],
  note: '本机作者反馈',
  ...changes,
});
const identity = ({ id, version }) => ({ id, version });
function patrolLog(log) {
  return JSON.parse(
    execFileSync(process.execPath, ['evals/quality-log/cli.js', '--file', log], { encoding: 'utf8' }),
  );
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'quality-writing-'));
  const directory = join(home, 'discussion-quality');
  const log = directory + '.jsonl';
  const files = createQualityFiles(directory);
  const store = createDiscussionStore(join(home, 'discussions'), { removeQuality: files.remove });
  const calls = [];
  const db = openWritingDatabase(join(home, 'writing.sqlite3'));
  const writing = createWritingService({
    store: db,
    publication: { close() {} },
    partner: () => ({ name: '伙伴署名', version: 1, soul: '写作' }),
    async generate(input) {
      calls.push(input);
      return { text: '私密回信', truncated: false };
    },
  });
  t.after(async () => {
    writing.close();
    await rm(home, { force: true, recursive: true });
  });
  const quality = createDiscussionQuality(store, files, writing.qualityRounds);
  const work = writing.create({ title: '私密标题', idea: '私密构思' });
  const owner = { work: work.id };
  const ask = (current, action, selection) =>
    writing.ask(
      {
        ...identity(current),
        action,
        ...(selection && { selection }),
        question: '私密问题',
        partnerId: 'mingbian',
      },
      () => {},
    );
  return {
    home,
    directory,
    files,
    store,
    db,
    log,
    writing,
    calls,
    work,
    owner,
    ask,
    quality,
    change: (command) => quality.change(owner, command),
    read: () => quality.read(owner),
    rows: async () => parseQualityLog(await readFile(log, 'utf8')),
  };
}

test('067 构思、初稿和改稿共用本机标注，采纳、编辑、另存和后续追问不改变历史范围', async (t) => {
  const { work, writing, calls, ask, change, read, quality, directory, log } = await fixture(t);
  const initial = await read();
  assert.deepEqual(initial.entries, []);
  assert.deepEqual(initial.singleReasons.slice(0, 2), ['贴合写作意图', '保留了我的语气']);
  const first = await ask(work, 'discuss');
  const target = first.turns[0].id;
  await assert.rejects(change(save(0, target, { reasons: ['讲清了原文'] })), /原因/);
  const concurrent = await Promise.allSettled([
    change(save(0, target, { reasons: ['贴合写作意图', '保留了我的语气'] })),
    change(save(0, target)),
  ]);
  assert.deepEqual(
    concurrent.map((v) => v.status),
    ['fulfilled', 'rejected'],
  );
  assert.match(concurrent[1].reason.message, /标注已变化/);
  const frozen = await change(save(1, 'all', { range: [target] }));
  assert.deepEqual(writing.get(work.id), first);
  const draft = await ask(first, 'draft');
  const selection = { start: 0, end: 2, text: '私密', exact: true };
  const suggestion = await ask(draft, 'suggest', selection);
  const key = suggestion.turns.at(-1).id;
  const applied = await writing.change({ ...identity(suggestion), op: 'apply', key });
  assert.deepEqual(await read(), frozen);
  const rewrite = await ask(applied, 'rewrite', selection);
  const edited = writing.edit({
    ...identity(rewrite),
    title: work.title,
    body: '手改文字',
    checkpoint: true,
  });
  assert.deepEqual(await read(), frozen);
  await assert.rejects(change(save(2, 'all', { range: [target] })), /范围已变化/);
  const range = edited.turns.map((turn) => turn.id);
  for (const [i, id] of range.slice(1).entries()) await change(save(i + 2, id));
  const updated = await change(save(5, 'all', { range }));
  assert.deepEqual(updated.entries[1].scope, { round: 4, replies: 4 });
  const other = await writing.change({ ...identity(edited), op: 'branch', key: String(edited.version) });
  assert.deepEqual((await quality.read({ work: other.id })).entries, []);
  await assert.rejects(quality.change({ work: other.id }, save(0, target)), /无法标注/);
  assert.deepEqual(await read(), updated);
  assert.equal(calls.length, 4);
  assert.doesNotMatch(JSON.stringify([calls, writing.get(work.id), other]), /本机作者反馈/);
  for (const file of [log, join(directory, 'writing-' + work.id + '.json')]) {
    const bytes = await readFile(file, 'utf8');
    assert.match(bytes, /本机作者反馈/);
    assert.doesNotMatch(bytes, /私密|伙伴署名|手改文字/);
  }
});

test('067 写作按已提交的回复校验，忽略中断与半成品，拒绝伪造来源、跨作品和过期改评', async (t) => {
  const { db, work, ask, owner, quality, read, change, files, store, log } = await fixture(t);
  const first = await ask(work, 'discuss');
  const turn = first.turns[0];
  const invalid = ['cancelled', 'interrupted', 'truncated', 'streaming', 'complete'].map((state) => ({
    ...turn,
    id: randomUUID(),
    state,
    reply: state === 'complete' ? '  ' : '片段',
  }));
  const failed = { ...turn, id: randomUUID(), state: 'failed', reply: '' };
  db.save({ ...first, turns: [turn, ...invalid, failed] }, first.version);
  for (const input of [
    { work: randomUUID() },
    { work: '../' + work.id },
    { work: work.id, document: 'writing' },
    { session: 'writing-' + work.id, document: 'writing' },
    { ...owner, turns: [] },
  ]) {
    await assert.rejects(quality.read(input));
    await assert.rejects(quality.change(input, save(0, turn.id)));
  }
  await assert.rejects(createDiscussionQuality(store, files).read(owner), /暂不可用/);
  for (const target of [...invalid.map((item) => item.id), turn.id + '/' + randomUUID()])
    await assert.rejects(change(save(0, target)), /无法标注/);
  await assert.rejects(change(save(0, 'all', { range: [failed.id, turn.id] })), /范围已变化/);
  await change(save(0, failed.id, { rating: '没帮上', reasons: ['生成失败'] }));
  const report = patrolLog(log);
  assert.equal(report.candidates[0].source, 'writing');
  assert.match(report.candidates[0].drafts[0].setup, /改写/);
  assert.doesNotMatch(JSON.stringify(report), /联网核查|本机作者反馈/);
  const all = await change(save(1, 'all', { range: [turn.id, failed.id] }));
  assert.deepEqual(all.entries[1].scope, { round: 7, replies: 2 });
  await change({ type: 'remove', target: failed.id, revision: 2 });
  await assert.rejects(change(save(2, failed.id)), /标注已变化/);
  assert.deepEqual((await read()).entries, [all.entries[1]]);
});

test('067 全文讨论与同 ID 作品的标注不互相覆盖，停用、恢复、重建和删除阅读讨论均保留写作反馈', async (t) => {
  const { db, work, ask, store, writing, quality, directory, log, rows, files, read } = await fixture(t);
  const document = 'a'.repeat(64);
  const { id } = await store.create(document, { text: '', scope: 'document', page: null, scroll: 0 });
  const first = await ask(work, 'discuss');
  const target = first.turns[0].id;
  db.save({ ...first, id }, null);
  await store.update(id, (record) => {
    record.turns = [{ id: target, reply: '阅读回复', state: 'complete' }];
  });
  const reading = { document, session: id };
  const author = { work: id };
  await assert.rejects(quality.change(reading, save(0, target, { reasons: ['保留了我的语气'] })), /原因/);
  const [a, b] = await Promise.all([
    quality.change(reading, save(0, target, { note: '读者反馈' })),
    quality.change(author, save(0, target, { reasons: ['太啰嗦'] })),
  ]);
  assert.deepEqual((await read()).entries, []);
  const saved = await rows();
  assert.equal(saved.length, 2);
  const item = saved.find((row) => row.document === 'writing');
  assert.equal(item.id, 'writing-' + id + ':' + target);
  for (const patch of [
    { document },
    { session: id, id: id + ':' + target },
    {
      target: target + '/' + target,
      id: item.id + '/' + target,
    },
  ])
    assert.throws(() => parseQualityLog(JSON.stringify({ ...item, ...patch })), /无效/);
  const patrol = patrolLog(log);
  assert.equal(patrol.scanned, 2);
  assert.ok(patrol.candidates.some((entry) => entry.id === item.id));
  assert.doesNotMatch(JSON.stringify(patrol), /本机作者反馈|读者反馈/);
  await createQualityFiles(directory).rebuild(store);
  assert.deepEqual(
    (await rows()).find((r) => r.id === item.id),
    item,
  );
  await assert.rejects(files.remove(item.session));
  await writeFile(log, '损坏的日志');
  const restart = createQualityFiles(directory);
  await restart.rebuild(store, writing.qualityRounds);
  const restored = createDiscussionQuality(store, restart, writing.qualityRounds);
  assert.deepEqual(await restored.read(reading), a);
  assert.deepEqual(await restored.read(author), b);
  assert.equal((await rows()).length, 2);
  await store.remove(id);
  assert.deepEqual(
    (await rows()).map((row) => row.id),
    [item.id],
  );
  assert.deepEqual(await restored.read(author), b);
});
