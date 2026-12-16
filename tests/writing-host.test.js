import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createWriting } from '../src/main/bootstrap/writing.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { writingActions } from '../src/main/ipc/writing.js';
import { createLibrary } from '../src/main/library.js';

async function host(t) {
  const original = process.env.READING_WRITING_DISABLED;
  delete process.env.READING_WRITING_DISABLED;
  const home = await mkdtemp(join(tmpdir(), 'writing-host-'));
  t.after(async () => {
    if (original === undefined) delete process.env.READING_WRITING_DISABLED;
    else process.env.READING_WRITING_DISABLED = original;
    await rm(home, { recursive: true, force: true });
  });
  const library = createLibrary(join(home, 'library'));
  const discussions = createDiscussionStore(join(home, 'discussions'));
  const source = join(home, '示例.txt');
  await writeFile(source, '书架原文');
  const { item } = await library.addFile(source);
  await library.setStarred(item.id, true);
  await library.saveLocation(item.id, { page: 1, scroll: 12, progress: 15 });
  const shelf = await library.list();
  const session = await discussions.create(item.id, { text: '原文' });
  const open = () =>
    createWriting({
      home,
      library,
      companionRegistry: { get: () => assert.fail('本测试不应调用伙伴') },
    });
  async function checkReading() {
    const reopened = createLibrary(join(home, 'library'));
    assert.deepEqual(await reopened.list(), shelf);
    assert.equal((await reopened.get(item.id)).body.text, '书架原文');
    assert.deepEqual(await createDiscussionStore(join(home, 'discussions')).read(session.id), session);
    await reopened.setStarred(item.id, false);
    assert.deepEqual((await library.list()).starred, []);
  }
  return { home, open, checkReading, path: join(home, 'writing.sqlite3') };
}

test('062 AC-2 环境停用不创建写作库，不影响本机阅读与原讨论', async (t) => {
  const { home, open, checkReading } = await host(t);
  process.env.READING_WRITING_DISABLED = '1';
  const before = await readdir(home);
  assert.equal(open(), null);
  assert.deepEqual(await readdir(home), before);
  await checkReading();
});

for (const invalid of ['文件损坏', '版本过新']) {
  test('062 AC-2 写作库' + invalid + '保留原件，旧书架仍可读写且不记录路径或内容', async (t) => {
    const { home, open, checkReading, path } = await host(t);
    if (invalid === '文件损坏') await writeFile(path, '只留本机的合成内容');
    else {
      const db = new DatabaseSync(path);
      try {
        db.exec(
          "CREATE TABLE future(body TEXT); INSERT INTO future VALUES ('只留本机的合成内容'); PRAGMA user_version=999;",
        );
      } finally {
        db.close();
      }
    }
    const before = await readFile(path);
    const warning = t.mock.method(console, 'warn', () => {});
    assert.equal(open(), null);
    assert.deepEqual(await readFile(path), before);
    assert.equal(warning.mock.callCount(), 1);
    const message = warning.mock.calls[0].arguments.join(' ');
    assert.ok(!message.includes(home));
    assert.doesNotMatch(message, /只留本机的合成内容/u);
    await checkReading();
  });
}

const events = ['destroyed', 'did-start-loading', 'render-process-gone'];
function channel() {
  const sender = new EventEmitter();
  const sent = [];
  sender.isDestroyed = () => sender.destroyed === true;
  sender.send = (...args) => sent.push(args);
  const listeners = (expected) => {
    for (const event of events) assert.equal(sender.listenerCount(event), expected, event);
  };
  return { sender, sent, listeners };
}

test('062 AC-3 停用时只有列表返回空能力，每项写作请求严格核对参数个数', async () => {
  const inactive = writingActions(null);
  const actions = writingActions({});
  for (const [name, action] of Object.entries(actions)) {
    const size = name === 'writing:list' ? 0 : ['writing:ask', 'writing:preview'].includes(name) ? 2 : 1;
    const args = Array(size).fill(randomUUID());
    if (!size) assert.equal(await inactive[name]({}), null);
    else {
      await assert.rejects(async () => inactive[name]({}, ...args), /不可用/u, name);
      await assert.rejects(async () => action({}, ...args.slice(1)), /参数无效/u, name);
    }
    await assert.rejects(async () => action({}, ...args, '多余'), /参数无效/u, name);
  }
});

test('062 AC-3 宿主启用时阻断非法值、额外字段与无归属项目，合法作品可重开', async (t) => {
  const { open, checkReading } = await host(t);
  const writing = open();
  assert.ok(writing);
  const { sender, listeners } = channel();
  let work;
  try {
    const actions = writingActions(writing);
    const call = (method, ...args) => actions['writing:' + method]({ sender }, ...args);
    await assert.rejects(call('create', { title: '示例', body: '未核准的额外字段' }), /输入/u);
    await assert.rejects(call('create', { projectId: randomUUID() }), /项目/u);
    await assert.rejects(call('get', '../library'), /输入/u);
    await assert.rejects(call('ask', '非请求编号', {}), /请求/u);
    await assert.rejects(call('ask', randomUUID(), { action: 'draft' }), /输入/u);
    listeners(0);
    assert.deepEqual((await call('list')).works, []);
    work = await call('create', { title: '本机作品' });
    await assert.rejects(call('preview', work.id, '1'), /输入/u);
    await assert.rejects(call('edit', { ...work, id: randomUUID() }), /输入/u);
    assert.deepEqual(await call('get', work.id), work);
  } finally {
    writing.close();
  }
  const reopened = open();
  try {
    assert.deepEqual(reopened.get(work.id), work);
  } finally {
    reopened.close();
  }
  await checkReading();
});

test('062 AC-3 每次请求仅发送自己的更新，结束后清理各自的监听器', async () => {
  const { sender, sent, listeners } = channel();
  const pending = [];
  const ask = writingActions({
    ask(input, update, signal) {
      const { promise, resolve } = Promise.withResolvers();
      pending.push({ input, update, signal, resolve });
      return promise;
    },
  })['writing:ask'];
  const first = randomUUID(),
    second = randomUUID();
  const left = ask({ sender }, first, '甲');
  const right = ask({ sender }, second, '乙');
  listeners(2);
  pending[1].update('乙的回复');
  pending[0].update('甲的回复');
  assert.deepEqual(sent, [
    ['writing:update', second, '乙的回复'],
    ['writing:update', first, '甲的回复'],
  ]);
  pending[0].resolve('甲完成');
  assert.equal(await left, '甲完成');
  listeners(1);
  sender.emit('did-start-loading');
  assert.equal(pending[0].signal.aborted, false);
  assert.equal(pending[1].signal.aborted, true);
  pending[1].update('窗口变化后不能再发');
  pending[1].resolve('乙取消');
  assert.equal(await right, '乙取消');
  assert.equal(sent.length, 2);
  listeners(0);
});

test('062 AC-3 销毁、重载和渲染进程退出时终止本轮，丢弃后续进度并清除监听器', async () => {
  for (const event of events) {
    const { sender, sent, listeners } = channel();
    const ask = writingActions({
      async ask(_input, update, signal) {
        listeners(1);
        assert.equal(signal.aborted, false);
        if (event === 'destroyed') sender.destroyed = true;
        sender.emit(event);
        assert.equal(signal.aborted, true);
        update('迟到的进度');
      },
    })['writing:ask'];
    await ask({ sender }, randomUUID(), {});
    assert.deepEqual(sent, []);
    listeners(0);
  }
});

test('062 AC-3 传输及读取异常不在 IPC 消息中暴露路径、稿件或内部错误码，保留安全提示', async () => {
  const { sender, listeners } = channel();
  const failure = () => {
    throw Object.assign(Error('transport /private/fixture.sqlite3 合成稿件'), { code: 'PRIVATE_TEST' });
  };
  sender.send = failure;
  const actions = writingActions({
    list: failure,
    get: failure,
    ask: (_input, update) => update('稿件'),
    preview: () => {
      throw Error('定稿已变化，请重新核对。');
    },
  });
  for (const [name, args] of [
    ['ask', [randomUUID(), {}]],
    ['get', [randomUUID()]],
    ['list', []],
  ]) {
    await assert.rejects(
      async () => actions['writing:' + name]({ sender }, ...args),
      (error) => {
        assert.equal(error.message, '无法完成这次操作，请检查本机文件或连接。');
        assert.equal(error.code, undefined);
        return true;
      },
    );
    listeners(0);
  }
  await assert.rejects(actions['writing:preview']({ sender }, randomUUID(), 1), /定稿已变化，请重新核对/u);
});
