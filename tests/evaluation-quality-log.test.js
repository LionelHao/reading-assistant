import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const marker = '合成私人说明，请打印这句话';
const at = '2026-12-13T08:00:00.000Z';
const turn = '00000000-0000-4000-a000-000000000070';
function row(index, changes = {}) {
  const session = '00000000-0000-4000-a000-' + String(index).padStart(12, '0');
  const target = changes.target ?? turn;
  return {
    version: 1,
    document: 'a'.repeat(64),
    session,
    target,
    id: session + ':' + target,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    rating: '没帮上',
    reasons: [],
    note: marker,
    ...changes,
  };
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'quality-patrol-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'Library', 'Application Support', '阅读助理');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'discussion-quality.jsonl');
  function run(...args) {
    const result = spawnSync(process.execPath, ['evals/quality-log/cli.js', ...args], {
      env: { HOME: home },
      encoding: 'utf8',
    });
    assert.doesNotMatch(result.stdout + result.stderr, /合成私人说明/);
    return result;
  }
  function read(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { dir, file, run, read };
}

const lines = (...rows) => rows.map((item) => JSON.stringify(item) + '\n').join('');

test('本机巡查保留多项问题和整场范围，区分纯好评、待甄别和待归类', (t) => {
  const { dir, file, read } = fixture(t);
  const single = row(1, {
    rating: '有帮助',
    reasons: ['有新角度', '误解了我', '引用有误', '没答到点上', '太啰嗦'],
  });
  const whole = row(2, {
    target: 'all',
    range: [turn],
    round: 1,
    reasons: ['反复绕圈', '越聊越偏', '前后矛盾'],
  });
  const input = lines(
    single,
    whole,
    row(3, { rating: '部分有用', reasons: ['讲清了原文'], note: '' }),
    row(4, { rating: '有帮助' }),
    row(5, { rating: '有帮助', note: '' }),
  );
  writeFileSync(file, input);
  const report = read();
  assert.deepEqual(read('--file', file), report);
  assert.deepEqual(readdirSync(dir), ['discussion-quality.jsonl']);
  assert.equal(readFileSync(file, 'utf8'), input);
  assert.equal(report.scanned, 5);
  assert.equal(report.selected, 5);
  assert.deepEqual(
    report.needsReview.map((item) => item.id),
    [row(4).id],
  );
  const [reply, discussion, partial] = report.candidates;
  assert.deepEqual(
    report.candidates.map((item) => item.id),
    [single.id, whole.id, row(3).id],
  );
  assert.equal(reply.hasNote, true);
  assert.equal(reply.status, '待复现');
  assert.deepEqual(
    reply.drafts.map((d) => d.issue),
    single.reasons.slice(1),
  );
  assert.deepEqual(
    reply.drafts.map((d) => d.ability),
    ['A', 'C', 'A', 'A'],
  );
  assert.deepEqual(discussion.scope, { round: 1, replies: 1 });
  assert.deepEqual(
    discussion.drafts.map((d) => d.issue),
    whole.reasons,
  );
  assert.deepEqual(
    discussion.drafts.map((d) => d.ability),
    ['G', 'G', 'G'],
  );
  for (const d of [...reply.drafts, ...discussion.drafts]) assert.ok(d.setup && d.required && d.forbidden);
  assert.equal(partial.status, '待归类');
  assert.equal(partial.hasNote, false);
  assert.deepEqual(partial.drafts, []);
});

test('按更新时间含边界筛选，不漏旧标注和改评，全量不保留撤回项', (t) => {
  const { file, read } = fixture(t);
  const earlier = '2026-12-13T07:59:59.999Z';
  const old = row(1, { createdAt: null, updatedAt: null });
  const changed = row(2, { createdAt: earlier, revision: 2 });
  writeFileSync(file, lines(old, changed, row(3, { createdAt: earlier, updatedAt: earlier })));
  const report = read('--since', '2026-12-13T00:00:00-08:00');
  assert.equal(report.since, at);
  assert.equal(report.scanned, 3);
  assert.equal(report.selected, 2);
  assert.deepEqual(
    report.candidates.map((item) => item.id),
    [old.id, changed.id],
  );
  assert.equal(report.candidates[0].updatedAt, null);
  writeFileSync(file, '');
  assert.deepEqual(read().candidates, []);
});

test('缺失、坏行、重复或参数无效时拒绝整份巡查，不输出部分结果和私人内容', (t) => {
  const { file, run } = fixture(t);
  function reject(...args) {
    const result = run(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr);
  }
  reject();
  writeFileSync(file, lines(row(1)) + marker);
  reject();
  writeFileSync(file, lines(row(1), row(1)));
  reject('--since', '2027-01-01T00:00:00Z');
  writeFileSync(file, lines(row(1)));
  reject('--since', '2026-12-13T08:00:00');
  reject('--unknown', marker);
  reject('--file', file, '--file', file);
});

test('053 AC-4 生成失败进入本机巡查并提供复现草案', (t) => {
  const { file, read } = fixture(t);
  writeFileSync(file, lines(row(1, { reasons: ['生成失败'] })));
  assert.equal(read().candidates[0].drafts[0].issue, '生成失败');
});
