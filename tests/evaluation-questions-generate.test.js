import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  loadSuite,
  readVolumes,
  rules,
  suiteHash,
  volumes,
} from '../evals/companions/comprehensive/dataset.js';
import { fingerprint } from '../evals/companions/dataset.js';
import { renderQuestionPages } from '../evals/questions/generate.js';
import { createReviewIO, questionFields } from '../evals/questions/state.js';
import { checkNotes } from '../evals/questions/verify.js';

function data(html) {
  const embedded = /<script id="rv-data" type="application\/json">([\s\S]*?)<\/script>/u.exec(html);
  assert.ok(embedded);
  assert.doesNotMatch(embedded[1], /[<>&]/u);
  return JSON.parse(embedded[1]);
}

test('043 AC-1 题库与两份离线页面逐题一致，入口不携题，正文无外部脚本', () => {
  const raw = readVolumes();
  const deck = loadSuite(raw);
  const pages = renderQuestionPages();
  const index = pages['index.html'];
  assert.match(index, /250 题/u);
  assert.doesNotMatch(index, /<script/iu);
  assert.ok(deck.every((q) => !index.includes(q.steps[0])));
  for (const volume of Object.keys(volumes)) {
    const name = volume + '.html';
    assert.ok(index.includes('href="' + name + '"'));
    const html = pages[name];
    const script = /<script>([\s\S]*?)<\/script>/u.exec(html)[1];
    assert.ok(
      html.includes("script-src 'sha256-" + createHash('sha256').update(script).digest('base64') + "'"),
    );
    assert.match(html, /default-src 'none'/u);
    assert.doesNotMatch(html, /<script\b[^>]*\bsrc=/iu);
    const page = data(html);
    const expected = deck.filter((card) => card.volume === volume);
    assert.equal(page.hash, suiteHash);
    assert.equal(page.suite, '040');
    assert.equal(page.volume, volume);
    assert.equal(page.cases.length, volume === 'development' ? 200 : 50);
    assert.deepEqual(page.memory, volume === 'development' ? raw[0].m : null);
    for (const [i, { proof, records, ...q }] of page.cases.entries()) {
      assert.equal(proof, fingerprint(expected[i]));
      assert.deepEqual({ ...q, window: expected[i].window }, expected[i]);
      assert.ok(!Object.hasOwn(q, 'window'));
      assert.ok(Array.isArray(records));
    }
  }
});

test('043 AC-1 拒绝未核准的题面，AC-2 只接收同版同题的离线检查状态', (t) => {
  const { id, family, volume } = loadSuite()[0];
  const meta = { dataset: suiteHash, suite: '040', mode: 'simulation', rules };
  const row = { id, family, volume, hard: 'fail', private: 'SECRET_IN_REPORT' };
  let damaged = false;
  let report = { meta, rows: [row] };
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).endsWith('/companion-suite/result.json')) return JSON.stringify(report);
    if (String(file).endsWith('/cross-book-anchor/result.json'))
      throw Object.assign(Error('absent'), { code: 'ENOENT' });
    if (damaged && String(file).endsWith('/development/questions.json')) return '[]';
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const page = renderQuestionPages()['development.html'];
  assert.doesNotMatch(page, /SECRET_IN_REPORT/u);
  assert.deepEqual(data(page).cases[0].records, [{ label: '041', status: 'fail' }]);
  const warn = t.mock.method(console, 'warn', () => {});
  for (report of [
    { meta: { ...meta, dataset: 'stale' }, rows: [row] },
    { meta, rows: [{ ...row, family: 'wrong' }] },
    { meta, rows: [{ ...row, hard: 'unknown' }] },
    { meta, rows: [row, row] },
  ]) {
    assert.deepEqual(data(renderQuestionPages()['development.html']).cases[0].records, []);
  }
  assert.equal(warn.mock.callCount(), 4);
  damaged = true;
  assert.throws(() => renderQuestionPages(), /040/u);
});

test('043 AC-4 交接命令只读核对原句与指纹，不把批注内容写到控制台', (t) => {
  const cwd = fs.mkdtempSync(join(tmpdir(), 'review-notes-043-'));
  t.after(() => fs.rmSync(cwd, { recursive: true }));
  const file = join(cwd, 'review-notes.json');
  const page = data(renderQuestionPages()['development.html']);
  const packet = createReviewIO(page, questionFields).handoff({
    id: 'E01',
    tab: 0,
    keep: [],
    drafts: [],
    notes: [
      {
        id: 'E01',
        kind: 'change',
        path: 'steps[0]',
        quote: '我没改',
        start: 0,
        body: 'PRIVATE_NOTE',
        chosen: true,
        key: 1,
      },
    ],
  });
  const cli = fileURLToPath(new URL('../evals/questions/cli.js', import.meta.url));
  const run = () => spawnSync(process.execPath, [cli, '--check-notes', file], { cwd, encoding: 'utf8' });
  fs.writeFileSync(file, JSON.stringify(packet));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /开发卷.*1 条意见/u);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_NOTE/u);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), packet);
  assert.deepEqual(fs.readdirSync(cwd), ['review-notes.json']);
  for (const change of [
    { id: 'E02' },
    { start: 1 },
    { family: 'E' },
    { proof: '0'.repeat(64) },
    { execute: true },
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...packet, notes: [{ ...packet.notes[0], ...change }] }));
    assert.throws(() => checkNotes(file));
  }
  assert.notEqual(run().status, 0);
});

test('043 AC-1 CLI 在原地址重复生成，发现用户修改或同名文件时保留全部原件', (t) => {
  const cwd = fs.mkdtempSync(join(tmpdir(), 'review-043-'));
  t.after(() => fs.rmSync(cwd, { recursive: true }));
  const cli = fileURLToPath(new URL('../evals/questions/cli.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const out = join(cwd, '.companion-reports/questions');
  const target = join(out, 'development.html');
  const original = fs.readFileSync(target, 'utf8');
  assert.deepEqual(fs.readdirSync(out).sort(), ['development.html', 'index.html', 'reserved.html']);
  const previous = '<!doctype html><title>旧版</title>';
  const hash = createHash('sha256').update(previous).digest('hex');
  const older = previous + '\n<!-- eval:questions development.html ' + hash + ' -->\n';
  fs.writeFileSync(target, older);
  const again = run('--out', out);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, first.stdout);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  const index = join(out, 'index.html');
  fs.appendFileSync(index, '用户笔记');
  fs.writeFileSync(target, older);
  assert.notEqual(run().status, 0);
  assert.ok(fs.readFileSync(index, 'utf8').endsWith('用户笔记'));
  assert.equal(fs.readFileSync(target, 'utf8'), older);
  fs.writeFileSync(join(cwd, 'index.html'), '已有入口');
  assert.notEqual(run('--out', cwd).status, 0);
  assert.deepEqual(fs.readdirSync(cwd).sort(), ['.companion-reports', 'index.html']);
  assert.equal(fs.readFileSync(join(cwd, 'index.html'), 'utf8'), '已有入口');
});
