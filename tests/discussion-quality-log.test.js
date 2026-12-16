import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDiscussionQuality } from '../src/main/application/discussion-quality.ts';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createQualityFiles } from '../src/main/infrastructure/discussion-quality.ts';

const document = 'a'.repeat(64);
const single = (target, note) => ({ target, rating: '部分有用', reasons: ['引用有误'], note });
const save = (revision, entry) => ({ type: 'save', revision, ...entry });

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'reading-quality-log-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, 'discussion-quality');
  const log = directory + '.jsonl';
  const files = createQualityFiles(directory);
  const root = join(home, 'discussions');
  const store = createDiscussionStore(root, { removeQuality: files.remove });
  const quality = createDiscussionQuality(store, files);
  async function discussion() {
    const { id: session } = await store.create(document, { text: '划线原文' });
    const speech = { id: randomUUID(), name: '伙伴名字', text: '伙伴原话', state: 'complete' };
    const turn = { id: randomUUID(), question: '读者原问', state: 'complete', speeches: [speech] };
    await store.update(session, (record) => record.turns.push(turn));
    const owner = { document, session };
    return {
      session,
      target: turn.id + '/' + speech.id,
      file: join(directory, session + '.json'),
      change: (command) => quality.change(owner, command),
      read: () => quality.read(owner),
    };
  }
  async function rows() {
    const raw = await readFile(log, 'utf8');
    assert.doesNotMatch(raw, /划线原文|伙伴名字|伙伴原话|读者原问/);
    return raw.trim()
      ? raw
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  }
  return {
    directory,
    root,
    log,
    store,
    discussion,
    rows,
    rebuild: () => createQualityFiles(directory).rebuild(store),
  };
}

test('046 跨讨论并发保存，单条与整场独立改评、撤回和清除，原存档仍兼容 044', async (t) => {
  const { discussion, log, rows, store, rebuild } = await fixture(t);
  const a = await discussion();
  const b = await discussion();
  const original = single(a.target, '原说明\n第二行');
  const other = single(b.target, '另一场说明');
  await Promise.all([a.change(save(0, original)), b.change(save(0, other))]);
  const first = await rows();
  assert.equal(first.length, 2);
  const one = first.find((row) => row.session === a.session);
  const two = first.find((row) => row.session === b.session);
  assert.equal(two.note, other.note);
  assert.equal(new Date(one.createdAt).toISOString(), one.createdAt);
  assert.equal(new Date(one.updatedAt).toISOString(), one.updatedAt);
  assert.deepEqual(one, {
    version: 1,
    document,
    session: a.session,
    id: a.session + ':' + a.target,
    revision: 1,
    createdAt: one.createdAt,
    updatedAt: one.updatedAt,
    ...original,
  });
  assert.deepEqual(JSON.parse(await readFile(a.file, 'utf8')), {
    version: 1,
    document,
    session: a.session,
    revision: 1,
    entries: [original],
  });
  if (process.platform !== 'win32') assert.equal((await stat(log)).mode & 0o077, 0);
  const whole = {
    target: 'all',
    rating: '没帮上',
    reasons: ['越聊越偏'],
    note: '整场说明',
    range: [a.target],
  };
  await a.change(save(1, whole));
  const all = (await rows()).find((row) => row.target === 'all');
  assert.equal(new Date(all.createdAt).toISOString(), all.createdAt);
  assert.equal(new Date(all.updatedAt).toISOString(), all.updatedAt);
  assert.deepEqual(all, {
    version: 1,
    document,
    session: a.session,
    id: a.session + ':all',
    revision: 2,
    createdAt: all.createdAt,
    updatedAt: all.updatedAt,
    ...whole,
    round: 1,
  });
  await a.change(save(2, single(a.target, '改评')));
  await rebuild();
  const current = await rows();
  assert.equal(current.length, 3);
  assert.deepEqual(
    current.find((row) => row.id === two.id),
    two,
  );
  assert.deepEqual(
    current.find((row) => row.id === all.id),
    all,
  );
  const changed = current.find((row) => row.id === one.id);
  assert.deepEqual(changed, { ...one, note: '改评', revision: 3, updatedAt: changed.updatedAt });
  assert.ok(changed.updatedAt >= one.updatedAt);
  await a.change({ type: 'remove', revision: 3, target: a.target });
  assert.deepEqual(
    (await rows()).filter((row) => row.session === a.session),
    [all],
  );
  await store.remove(a.session);
  assert.deepEqual(await rows(), [two]);
  await b.change({ type: 'remove', revision: 1, target: b.target });
  assert.deepEqual(await rows(), []);
});

test('046 启动补录旧存档，不虚构时间，恢复损坏日志并排除已写删除标记的讨论', async (t) => {
  const { directory, root, discussion, log, rows, rebuild } = await fixture(t);
  const a = await discussion();
  const b = await discussion();
  await mkdir(directory, { recursive: true });
  for (const { file, session, target } of [a, b]) {
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        document,
        session,
        revision: 1,
        entries: [single(target, '旧版说明')],
      }),
    );
  }
  await rebuild();
  const imported = await rows();
  assert.equal(imported.length, 2);
  assert.ok(imported.every((row) => row.createdAt === null && row.updatedAt === null));
  await writeFile(log, '{"note":"损坏的私密内容');
  await mkdir(join(root, '.removed'), { recursive: true });
  await writeFile(join(root, '.removed', b.session), '');
  await rebuild();
  assert.deepEqual(await rows(), [
    {
      version: 1,
      document,
      session: a.session,
      id: a.session + ':' + a.target,
      revision: 1,
      createdAt: null,
      updatedAt: null,
      ...single(a.target, '旧版说明'),
    },
  ]);
  await a.change(save(1, single(a.target, '更新旧标注')));
  const [updated] = await rows();
  assert.equal(updated.createdAt, null);
  assert.equal(new Date(updated.updatedAt).toISOString(), updated.updatedAt);
});

test('046 日志无法替换时不提交源记录，错误不携带私密说明，可在恢复后重试', async (t) => {
  const { discussion, log, rows } = await fixture(t);
  const a = await discussion();
  const saved = await a.change(save(0, single(a.target, '私密旧说明')));
  const source = await readFile(a.file, 'utf8');
  await rename(log, log + '.previous');
  await mkdir(log);
  const edit = save(1, single(a.target, '私密新说明'));
  await assert.rejects(a.change(edit), (error) => !error.message.includes('私密'));
  assert.equal(await readFile(a.file, 'utf8'), source);
  assert.deepEqual(await a.read(), saved);
  await rename(log, log + '.blocked');
  await rename(log + '.previous', log);
  await a.change(edit);
  assert.equal((await rows())[0].note, '私密新说明');
});

test('046 读盘失败保留现有日志和时间，凭据样式的说明不会复制到日志', async (t) => {
  const { directory, discussion, store, log, rows } = await fixture(t);
  const a = await discussion();
  const privateNote = '示例 api_key=synthetic-test-marker';
  await a.change(save(0, single(a.target, privateNote)));
  const before = await readFile(log, 'utf8');
  assert.doesNotMatch(before, /synthetic-test-marker/);
  assert.equal((await a.read()).entries[0].note, privateNote);
  assert.equal((await rows())[0].note, '[已隐藏疑似凭据]');
  const files = createQualityFiles(directory);
  await assert.rejects(
    files.rebuild({
      ...store,
      async read() {
        throw Object.assign(new Error('临时失败，含私密片段'), { code: 'EIO' });
      },
    }),
    (error) => !error.message.includes('私密片段'),
  );
  assert.equal(await readFile(log, 'utf8'), before);
  await files.rebuild(store);
  assert.deepEqual(await rows(), [JSON.parse(before)]);
});

test('046 补录只接受对应讨论的已完成目标，损坏存档不影响其他场次', async (t) => {
  const { discussion, rows, rebuild } = await fixture(t);
  const a = await discussion();
  const b = await discussion();
  await a.change(save(0, single(a.target, '甲场')));
  await b.change(save(0, single(b.target, '乙场')));
  const record = JSON.parse(await readFile(b.file, 'utf8'));
  record.entries[0].target = a.target;
  const broken = JSON.stringify(record);
  await writeFile(b.file, broken);
  await rebuild();
  assert.deepEqual(
    (await rows()).map((row) => row.note),
    ['甲场'],
  );
  assert.equal(await readFile(b.file, 'utf8'), broken);
});

test('046 最终替换失败同时回滚新建和改评，旧版本可重试', async (t) => {
  const { directory, discussion, log, rows } = await fixture(t);
  const a = await discussion();
  const b = await discussion();
  const first = await a.change(save(0, single(a.target, '原标注')));
  const before = await rows();
  const move = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (source, destination) => {
    if (destination === log) throw new Error('模拟无法替换');
    return move(source, destination);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(a.change(save(1, single(a.target, '不应提交'))), /无法更新/);
    await assert.rejects(b.change(save(0, single(b.target, '不应新建'))), /无法更新/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await a.read(), first);
  assert.equal((await b.read()).revision, 0);
  assert.deepEqual(await readdir(directory), [a.session + '.json']);
  assert.deepEqual(await rows(), before);
  await a.change(save(1, single(a.target, '可重试')));
  assert.equal((await rows())[0].note, '可重试');
});

test('053 AC-4 原有整场不扩张，历史失败标注可落盘并重建巡查日志', async (t) => {
  const { discussion, store, rows, rebuild } = await fixture(t);
  const a = await discussion();
  await a.change(save(0, { ...single('all', ''), range: [a.target], reasons: [] }));
  const failed = { id: randomUUID(), state: 'failed', text: '' };
  await store.update(a.session, ({ turns }) => {
    turns[0].state = 'failed';
    turns[0].speeches.push(failed);
  });
  assert.equal((await a.read()).entries[0].scope.replies, 1);
  const target = a.target.split('/')[0] + '/' + failed.id;
  await a.change(save(1, { ...single(target, ''), reasons: ['生成失败'] }));
  await rebuild();
  assert.deepEqual((await rows()).find((r) => r.target === target).reasons, ['生成失败']);
});
