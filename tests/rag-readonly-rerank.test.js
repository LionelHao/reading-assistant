import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWarmReranker, hasLocalReranker, scorePassages } from '../src/main/ai/rag/rerank.ts';

test('精排状态检查与启动路径一致，任何一项缺失、不可执行或是目录均不可用', (t) => {
  let missing;
  let directory;
  const checked = new Map();
  const access = t.mock.method(fs, 'accessSync', (file, mode) => {
    checked.set(file, mode);
    if (file === missing) throw new Error('inaccessible');
  });
  const stat = t.mock.method(fs, 'statSync', (file) => ({ isFile: () => file !== directory }));
  syncBuiltinESMExports();
  try {
    assert.equal(hasLocalReranker(), true);
    assert.equal(checked.size, 7);
    const [python, script, ...model] = checked.keys();
    assert.match(python, /reranker[/\\]\.venv[/\\]bin[/\\]python$/);
    assert.equal(checked.get(python), fs.constants.X_OK);
    assert.ok(script.endsWith(join('scripts', 'reranker.py')));
    for (const file of model) assert.ok(file.startsWith(join(python, '../../..', 'model')));
    for (const file of [script, ...model]) assert.equal(checked.get(file), fs.constants.R_OK);
    for (const file of checked.keys()) {
      missing = file;
      assert.equal(hasLocalReranker(), false);
      missing = undefined;
      directory = file;
      assert.equal(hasLocalReranker(), false);
      directory = undefined;
    }
  } finally {
    access.mock.restore();
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});

test('精排进程保温、单工、取消、协议故障恢复与闲时回收', { timeout: 10000 }, async (t) => {
  const launches = [];
  const spawn = childProcess.spawn;
  const mock = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.deepEqual([args[0], args[2]], ['-I', '--worker']);
    assert.equal(options.env.HF_HUB_OFFLINE, '1');
    assert.equal(options.env.HF_HUB_DISABLE_TELEMETRY, '1');
    assert.doesNotMatch(JSON.stringify({ command, args, options }), /PRIVATE|KEY/);
    const worker = spawn(
      process.execPath,
      [
        '-e',
        `
      let n = 0;
      require('node:readline').createInterface({ input: process.stdin }).on('line', (input) => {
        const { question, passages } = JSON.parse(input);
        if (question === 'PRIVATE slow') return;
        if (question === 'PRIVATE error') return console.log('PRIVATE malformed');
        n++;
        console.log(JSON.stringify(passages.map((_,i) => i + n)));
      });
    `,
      ],
      options,
    );
    launches.push(worker);
    return worker;
  });
  syncBuiltinESMExports();
  const warm = createWarmReranker(300);
  t.after(() => {
    warm.close();
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const answer = (question, signal = new AbortController().signal) =>
    scorePassages(question, ['PRIVATE 1', 'PRIVATE 2'], signal, warm.score);
  assert.deepEqual(await answer('PRIVATE\n原文'), [1, 2]);
  assert.deepEqual(await answer('PRIVATE again'), [2, 3]);
  assert.equal(launches.length, 1);
  const stop = new AbortController();
  const slow = answer('PRIVATE slow', stop.signal);
  await assert.rejects(answer('PRIVATE busy'), /BGE/);
  stop.abort();
  await assert.rejects(slow, { name: 'AbortError' });
  assert.equal(launches[0].killed, true);
  await assert.rejects(answer('PRIVATE error'), (error) => !error.message.includes('PRIVATE'));
  assert.equal(launches[1].killed, true);
  assert.deepEqual(await answer('PRIVATE restarted'), [1, 2]);
  await once(launches[2], 'exit');
  assert.equal(launches[2].killed, true);
  warm.close();
  await assert.rejects(answer('PRIVATE closed'), /BGE/);
  assert.equal(launches.length, 3);
});

test(
  'Python 常驻与单次进程互斥，进程回收后锁释放，仅使用替身打分',
  { timeout: 10000, skip: process.platform === 'win32' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'reading-warm-worker-'));
    const args = [
      '-I',
      '-B',
      '-c',
      `
import runpy, sys, tempfile
tempfile.tempdir = sys.argv.pop(1)
scorer = runpy.run_path('scripts/reranker.py')
scorer['respond'].__globals__['score'] = lambda question, passages: [len(p) for p in passages]
scorer['main']()
`,
      root,
    ];
    const worker = childProcess.spawn('python3', [...args, '--worker'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    t.after(async () => {
      if (worker.exitCode === null) worker.kill('SIGKILL');
      await rm(root, { recursive: true, force: true });
    });
    const input = JSON.stringify({ question: 'PRIVATE', passages: ['one', 'four'] }) + '\n';
    const single = () => childProcess.spawnSync('python3', args, { input, encoding: 'utf8', timeout: 3000 });
    for (let i = 0; i < 2; i++) {
      const line = once(worker.stdout, 'data');
      worker.stdin.write(input);
      const [reply] = await line;
      assert.deepEqual(JSON.parse(reply.toString()), [3, 4]);
      const busy = single();
      assert.notEqual(busy.status, 0);
      assert.match(busy.stderr, /BlockingIOError/);
    }
    const exited = once(worker, 'exit');
    worker.stdin.end();
    assert.deepEqual(await exited, [0, null]);
    assert.deepEqual(JSON.parse(single().stdout), [3, 4]);
  },
);
