import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDiscussionQuality } from '../src/main/application/discussion-quality.ts';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createQualityFiles } from '../src/main/infrastructure/discussion-quality.ts';

const document = '1'.repeat(64);
const save = (revision, target, changes) => ({
  type: 'save',
  revision,
  target,
  rating: '有帮助',
  reasons: [],
  note: '',
  ...changes,
});
const legacy = () => ({ id: randomUUID(), question: '读者原问', reply: '旧版原答', state: 'complete' });
const speech = (state, phase = 'first') => ({
  id: randomUUID(),
  name: '明辨',
  phase,
  state,
  text: '伙伴原话',
});

async function fixture(t, turns = [legacy()]) {
  const home = await mkdtemp(join(tmpdir(), 'reading-quality-'));
  t.after(() => rm(home, { force: true, recursive: true }));
  const directory = join(home, 'discussion-quality');
  const files = createQualityFiles(directory);
  const store = createDiscussionStore(join(home, 'discussions'), { removeQuality: files.remove });
  // 无 scope 的原有选区也要能标注。
  const { id } = await store.create(document, { text: '划线原文' });
  await store.update(id, (session) => {
    session.turns = turns;
  });
  const owner = { document, session: id };
  const quality = createDiscussionQuality(store, files);
  return {
    store,
    files,
    owner,
    quality,
    turns,
    directory,
    file: join(directory, id + '.json'),
    read: () => quality.read(owner),
    change: (command) => quality.change(owner, command),
  };
}

test('044 单条按发言定位，同轮互答、失败轮中的完整发言、重试和旧回复互不覆盖', async (t) => {
  const old = legacy();
  const first = speech('complete');
  const response = speech('complete', 'response');
  const failed = speech('failed');
  const turn = { ...legacy(), state: 'failed', speeches: [first, response, failed] };
  const retry = { ...legacy(), retryOf: turn.id, speeches: [speech('complete')] };
  const { store, owner, change, read, directory, file } = await fixture(t, [old, turn, retry]);
  const before = await store.all();
  const targets = [
    old.id,
    turn.id + '/' + first.id,
    turn.id + '/' + response.id,
    retry.id + '/' + retry.speeches[0].id,
  ];
  const empty = await read();
  assert.equal(empty.revision, 0);
  assert.deepEqual(empty.ratings, ['有帮助', '部分有用', '没帮上']);
  assert.deepEqual(empty.entries, []);
  for (const [i, id] of targets.entries()) await change(save(i, id));
  const updated = await change(
    save(4, targets[2], { rating: '部分有用', reasons: ['有新角度', '引用有误'], note: '  一条本机反馈  ' }),
  );
  assert.deepEqual(
    updated.entries.map((entry) => entry.target),
    targets,
  );
  assert.equal(updated.entries[1].rating, '有帮助');
  assert.equal(updated.entries[2].note, '一条本机反馈');
  assert.equal(updated.entries[2].rating, '部分有用');
  assert.deepEqual(updated.entries[2].reasons, ['有新角度', '引用有误']);
  const restarted = createDiscussionQuality(store, createQualityFiles(directory));
  assert.deepEqual(await restarted.read(owner), updated);
  assert.deepEqual(await store.all(), before);
  assert.doesNotMatch(await readFile(file, 'utf8'), /划线原文|读者原问|伙伴原话|旧版原答|明辨/);
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o077, 0);
    assert.equal((await stat(directory)).mode & 0o077, 0);
  }
  assert.deepEqual(await readdir(directory), [owner.session + '.json']);
  const removed = await change({ type: 'remove', revision: 5, target: targets[2] });
  assert.deepEqual(
    removed.entries.map((entry) => entry.target),
    [targets[0], targets[1], targets[3]],
  );
  assert.doesNotMatch(await readFile(file, 'utf8'), /一条本机反馈/);
});

test('044 整场可独立标注，固定完整发言 ID，新回复不扩大历史评价，过期窗口不能盲写', async (t) => {
  const turn = { ...legacy(), speeches: [speech('complete'), speech('complete')] };
  const pending = { ...legacy(), state: 'streaming' };
  const { owner, store, change, read, file } = await fixture(t, [turn, pending]);
  const range = turn.speeches.map((item) => turn.id + '/' + item.id);
  const all = save(0, 'all', { range, rating: '没帮上', reasons: ['反复绕圈'] });
  for (const stale of [
    [],
    range.slice(1),
    range.toReversed(),
    [range[0], range[0]],
    [...range, pending.id],
  ]) {
    await assert.rejects(change({ ...all, range: stale }));
  }
  const initial = await change(all);
  assert.deepEqual(initial.entries[0].scope, { round: 1, replies: 2 });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).entries[0].range, range);
  await store.update(owner.session, (session) => {
    session.turns[1].state = 'complete';
  });
  assert.deepEqual(await read(), initial);
  await assert.rejects(change({ ...all, revision: 1 }), /讨论范围/);
  await change(save(1, range[0]));
  const updated = await change({ ...all, revision: 2, range: [...range, pending.id] });
  assert.deepEqual(updated.entries[0].scope, { round: 2, replies: 3 });
  assert.equal(updated.entries[0].rating, '没帮上');
  assert.equal(updated.entries[1].rating, '有帮助');
});

test('044 插入较早的同步轮次后仍按保存时的范围预览，损坏的范围不能覆盖', async (t) => {
  const { owner, store, change, read, file, turns } = await fixture(t, [legacy(), legacy()]);
  const range = turns.map((turn) => turn.id);
  const before = await change(save(0, 'all', { range }));
  await store.update(owner.session, (session) => {
    session.turns.splice(1, 0, legacy());
  });
  assert.deepEqual(await read(), before);
  await assert.rejects(change(save(1, 'all', { range })), /讨论范围/);
  const record = JSON.parse(await readFile(file, 'utf8'));
  for (const patch of [
    { round: 1 },
    { round: 4 },
    { range: range.toReversed() },
    { range: [range[0], range[0]] },
  ]) {
    const bytes = JSON.stringify({ ...record, entries: [{ ...record.entries[0], ...patch }] });
    await writeFile(file, bytes);
    await assert.rejects(change(save(1, range[0])), /保留原记录/);
    assert.equal(await readFile(file, 'utf8'), bytes);
  }
});

test('044 拒绝无效锚点、错归属、无效标识、未知字段、错误原因和未完成发言', async (t) => {
  const invalid = ['failed', 'cancelled', 'interrupted', 'streaming', 'pending'].map((state) =>
    speech(state),
  );
  const turn = { ...legacy(), speeches: [...invalid, { ...speech('complete'), text: '   ' }] };
  const old = legacy();
  const { read, change, store, files, owner, quality } = await fixture(t, [old, turn]);
  for (const input of [
    null,
    { ...owner, extra: true },
    { ...owner, document: '2'.repeat(64) },
    { ...owner, session: '../data' },
  ]) {
    await assert.rejects(quality.read(input));
    await assert.rejects(quality.change(input, save(0, old.id)));
  }
  await assert.rejects(files.remove('../data'));
  for (const target of [turn.id, ...turn.speeches.map((s) => turn.id + '/' + s.id), randomUUID(), 'all']) {
    await assert.rejects(change(save(0, target)));
  }
  for (const patch of [
    { rating: '喜欢' },
    { reasons: ['反复绕圈'] },
    { reasons: ['有新角度', '有新角度'] },
    { note: '字'.repeat(301) },
    { note: null },
    { revision: -1 },
    { rawText: '不应进入' },
    { range: [old.id] },
    { target: 'all', range: [old.id], reasons: ['引用有误'] },
  ])
    await assert.rejects(change(save(0, old.id, patch)));
  assert.equal((await change(save(0, old.id, { note: '字'.repeat(300) }))).entries[0].note.length, 300);
  for (const anchor of [
    { scope: 'document', text: '全文' },
    { scope: 'selection', text: ' ' },
  ]) {
    await store.update(owner.session, (session) => {
      session.anchor = anchor;
    });
    await assert.rejects(read());
    await assert.rejects(change(save(1, old.id)));
  }
});

test('044 标注和删除串行，最后一项移除后不接受初始版本，删除讨论同时移除本机标注', async (t) => {
  const { store, owner, change, read, turns, directory } = await fixture(t);
  const target = turns[0].id;
  const outcomes = await Promise.allSettled([change(save(0, target)), change(save(0, target))]);
  assert.deepEqual(
    outcomes.map((item) => item.status),
    ['fulfilled', 'rejected'],
  );
  const empty = await change({ type: 'remove', revision: 1, target });
  assert.equal(empty.revision, 2);
  assert.deepEqual(empty.entries, []);
  await assert.rejects(change(save(0, target)), /质量标注已变化/);
  await assert.rejects(change({ type: 'remove', revision: 2, target }));
  await change(save(2, target));
  await assert.rejects(
    store.remove(owner.session, () => {
      throw new Error('已阻止删除');
    }),
  );
  assert.equal((await read()).revision, 3);
  await Promise.all([store.remove(owner.session), assert.rejects(change(save(3, target)))]);
  await assert.rejects(read());
  assert.deepEqual(await readdir(directory), []);
});

test('044 坏存档、错配目标和写入失败保留旧文件，错误不透露原文', async (t) => {
  const { change, read, owner, file, turns, files, store } = await fixture(t);
  const valid = await change(save(0, turns[0].id));
  const broken = createDiscussionQuality(store, {
    ...files,
    write: async () => {
      throw new Error('写入失败');
    },
  });
  await assert.rejects(broken.change(owner, save(1, turns[0].id, { rating: '部分有用' })), /写入失败/);
  assert.deepEqual(await read(), valid);
  const record = JSON.parse(await readFile(file, 'utf8'));
  for (const bytes of [
    '无法解析的私密内容',
    JSON.stringify({ ...record, version: 2 }),
    JSON.stringify({ ...record, revision: 0 }),
    JSON.stringify({ ...record, session: randomUUID() }),
    JSON.stringify({ ...record, revision: 2, entries: [...record.entries, ...record.entries] }),
    JSON.stringify({ ...record, entries: [{ ...record.entries[0], target: randomUUID() }] }),
  ]) {
    await writeFile(file, bytes);
    await assert.rejects(read(), (error) => !error.message.includes('私密内容'));
    await assert.rejects(change(save(1, turns[0].id)));
    assert.equal(await readFile(file, 'utf8'), bytes);
  }
});
