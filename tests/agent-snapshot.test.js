import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { promisify } from 'node:util';

const sources = { current: true, shelf: true, work: true, viewpoints: false, daily: false, inbox: false };
const local = { allowStale: true };
const inventory = {
  projectCount: 9,
  note: '上次成功同步时间未知。',
  hits: Array.from({ length: 9 }, (_, i) => ({
    kind: 'project',
    title: '项目' + i,
    path: '10-Projects/小舟 ' + i + '/design.md',
    text: '项目设计' + i,
    locator: 'L1-L2',
    url: 'https://example.invalid/frozen/' + i + '#L1-L2',
  })),
};

// Model both the CLI and the local connection. No actual vault, files or processes.
async function fixture(t) {
  const previous = process.env;
  process.env = { ...previous, DEVBRAIN_RAG_PATH: '/synthetic', DEVBRAIN_RAG_ENABLED: '1' };
  const state = { available: true, calls: [], result: inventory };
  const exists = t.mock.method(fs, 'existsSync', (path) => path !== '/synthetic/index' || state.available);
  const original = childProcess.execFile;
  childProcess.execFile = Object.assign(() => assert.fail('unexpected process'), {
    [promisify.custom]: async (_python, args) => {
      state.calls.push(args.slice(2));
      if (state.result instanceof Error) throw state.result;
      return { stdout: JSON.stringify(state.result) };
    },
  });
  syncBuiltinESMExports();
  t.after(() => {
    process.env = previous;
    childProcess.execFile = original;
    exists.mock.restore();
    syncBuiltinESMExports();
  });
  const { createProjectSearch } = await import('../src/main/project-search.js?' + t.name);
  const projects = createProjectSearch('/synthetic/index', { queryEmbedding: false });
  t.after(projects.close);
  return { projects, state, signal: new AbortController().signal };
}

test('089 AC-1 阅读索引自动就绪后仍保留独立写作的旧范围', async (t) => {
  const { projects, state, signal } = await fixture(t);
  const full = { daily: true, inbox: true };
  const previous = { daily: false, inbox: false };
  state.result = { current: true, preferences: previous, indexedPreferences: previous };
  await projects.refresh();
  assert.notEqual(projects.status(), 'ready');
  assert.equal((await projects.vaultStatus()).current, false);
  state.result = { current: true, preferences: full, indexedPreferences: full, error: null };
  await projects.refresh();
  assert.equal(projects.status(), 'ready');
  assert.deepEqual(await projects.vaultStatus(), state.result);
  assert.deepEqual(await projects.readPreferences(), previous);
  assert.deepEqual(await projects.forWriting.vaultStatus(), { ...state.result, preferences: previous });
  const daily = { ...sources, work: false, daily: true };
  const result = await projects.forWriting.search('日记', undefined, false, signal, '', daily);
  assert.deepEqual(result.hits, []);
  assert.ok(state.calls.every(([name]) => name === 'status' || name === 'refresh'));
  assert.equal(daily.daily, true);
});

test('AC-4 仅显式授予工作笔记即可盘点，追读使用精确标识，保留本地副本说明', async (t) => {
  const { projects, state, signal } = await fixture(t);
  assert.equal(projects.connected(), true);
  const all = await projects.search('项目', undefined, false, signal, '', sources, true, local);
  assert.deepEqual(all, inventory);
  const id = all.hits[6].path.split('/')[1];
  state.result = { hits: [all.hits[6]], note: '当时的版本可能过时。' };
  const one = await projects.search('设计', id, false, signal, '另一个项目', sources, false, local);
  assert.deepEqual(one, state.result);
  assert.deepEqual(state.calls, [
    ['snapshot-search', '/synthetic/index', '项目', '', 'false', JSON.stringify(sources), 'true', 'false'],
    [
      'snapshot-search',
      '/synthetic/index',
      '设计',
      '小舟 6',
      'false',
      JSON.stringify(sources),
      'false',
      'false',
    ],
  ]);
  state.result = inventory;
  await projects.search('项目', undefined, false, signal, '', sources, true);
  assert.deepEqual(state.calls.at(-1), ['project-inventory', '/synthetic/index', '项目']);
});

test('AC-4 原文预览最多 24 份，完整目录包含未预览项目的标识', async (t) => {
  const { projects, state, signal } = await fixture(t);
  const projectIds = Array.from({ length: 27 }, (_, i) => '样本 ' + i);
  const hits = projectIds.slice(0, 24).map((id) => ({
    ...inventory.hits[0],
    path: '10-Projects/' + id + '/design.md',
    text: '舟'.repeat(849) + '🚣',
  }));
  state.result = { projectCount: 27, projectIds, hits };
  const read = () => projects.search('', undefined, undefined, signal, '', sources, true, local);
  assert.deepEqual(await read(), state.result);
  projectIds[26] = projectIds[25];
  assert.deepEqual((await read()).hits, []);
});

test('AC-12 读取失败或本地副本缺失时不触发隐式刷新，不泄露原始异常', async (t) => {
  const { projects, state, signal } = await fixture(t);
  state.result = new Error('private query');
  const read = () => projects.search('项目', undefined, false, signal, '', sources, true, local);
  const error = await read();
  assert.deepEqual(error.hits, []);
  assert.match(error.note, /未能核对/u);
  assert.doesNotMatch(error.note, /private/u);
  state.available = false;
  assert.match((await read()).note, /完整本地副本/u);
  assert.equal(projects.connected(), false);
  assert.deepEqual(
    state.calls.map(([operation]) => operation),
    ['snapshot-search'],
  );
});

test('AC-13 / AC-15 权限未给、途中撤权、取消均不返回资料', async (t) => {
  const { projects, state, signal } = await fixture(t);
  const read = (allow, abort = signal) =>
    projects.search('项目', undefined, false, abort, '', allow, true, local);
  assert.deepEqual((await read(undefined)).hits, []);
  assert.deepEqual((await read({ ...sources, work: false })).hits, []);
  await assert.rejects(read(sources, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(state.calls.length, 0);
  const pending = read(sources);
  process.env.DEVBRAIN_RAG_ENABLED = '0';
  assert.deepEqual((await pending).hits, []);
  assert.equal(projects.connected(), false);
  assert.deepEqual((await read(sources)).hits, []);
  assert.equal(state.calls.length, 1);
});
