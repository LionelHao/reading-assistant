import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { offlineOnly, stream } from '../evals/companions/offline.js';

const transport = offlineOnly();
const { runReading } = await import('../evals/natural/reading.js');
const { blob } = await import('../evals/natural/reading-snapshot.js');
const { evidenceSchema } = await import('../evals/natural/program-shared.ts');
const { gradeProgram } = await import('../evals/natural/program.ts');
const sha = (text) => createHash('sha256').update(text).digest('hex');

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'natural-reading-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const id = 'a'.repeat(64);
  const root = join(home, 'library', 'documents', id);
  mkdirSync(root, { recursive: true });
  const item = { id, title: '模拟选文', kind: 'web', importedAt: '2026-01-01' };
  const text = '晴天。';
  const body = JSON.stringify({ text });
  writeFileSync(join(root, 'body.json'), body);
  writeFileSync(join(root, 'info.json'), JSON.stringify(item));
  const note = '30-Knowledge/样本/笔记 · 模拟.md';
  const content = '模拟原文第一行\n第二行';
  const revision = 'c'.repeat(40);
  const vault = join(home, 'vault');
  mkdirSync(join(vault, '30-Knowledge', '样本'), { recursive: true });
  writeFileSync(join(vault, note), content);
  mkdirSync(join(home, 'indexes'));
  const db = new DatabaseSync(join(home, 'indexes', 'dev-brain.sqlite3'));
  db.exec(
    'CREATE TABLE meta(key,value);CREATE TABLE files(path,oid);CREATE TABLE chunks(path,heading,locator)',
  );
  db.prepare('INSERT INTO meta VALUES (?,?)').run('sha', revision);
  db.prepare('INSERT INTO files VALUES (?,?)').run(note, blob(content));
  db.prepare('INSERT INTO chunks VALUES (?,?,?)').run(note, '模拟文档', 'L1-L2');
  db.close();
  const manifest = {
    books: [{ ...item, label: item.title, textSnapshot: sha(body) }],
    shelf: sha(JSON.stringify([id])),
    notes: { [note]: blob(content) },
    indexRevision: revision,
  };
  const card = {
    id: 'A01',
    actors: ['博远'],
    steps: ['你看呢？'],
    source: { document: id, kind: 'web', locator: '正文第 1–3 字符', page: null },
    materials: [text],
    answer: ['不应传入的判据'],
    required: [note + ' · 第 1–2 行。不要传入的批注。'],
  };
  return { card, options: { manifest, home, vault } };
}

function tool(name, args) {
  const delta = {
    tool_calls: [{ id: 'call', index: 0, function: { name, arguments: JSON.stringify(args) } }],
  };
  return new Response(
    'data: ' + JSON.stringify({ choices: [{ delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

async function run(card, options, respond = () => stream('模拟回复。')) {
  const requests = [];
  const trace = await transport.withReceiver(
    (messages) => {
      requests.push(messages);
      return respond(messages, requests.length);
    },
    () => runReading(card, options),
  );
  assert.equal(transport.blocked, 0);
  assert.doesNotMatch(JSON.stringify(requests), /不应传入的判据|不要传入的批注/u);
  assert.equal(trace.status, undefined, trace.reason);
  evidenceSchema.parse(trace.evidence);
  return { trace, requests };
}

test('100 阅读 · 探索目录、原文编号、交付证据与范围独立记录', async (t) => {
  const { card, options } = fixture(t);
  const { trace } = await run({ ...card, id: 'C03' }, options, (req, n) => {
    if (n === 1) return tool('list', { source: 'vault' });
    if (n === 2) return tool('list', { source: 'vault', ref: JSON.parse(req.at(-1).content).folders[0].ref });
    if (n === 3) return tool('read', { ref: JSON.parse(req.at(-1).content).documents[0].ref, query: '模拟' });
    return stream('这段文字 [2]。');
  });
  const { requests, entries, delivered, speeches } = trace.evidence;
  assert.deepEqual(
    requests.map((r) => r.batch),
    [1, 2, 3],
  );
  assert.equal(entries[1].parent, entries[0].title);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].ref, entries[1].ref);
  assert.equal(delivered[1].endLine, 2);
  assert.ok(delivered[1].seq > entries[1].seq);
  assert.deepEqual(speeches[0].citations, [2]);
});

test('100 阅读 · J 组共用首答，不共享分支。X1 追加追问并保留首份成绩', async (t) => {
  const { card, options } = fixture(t);
  const first = { ...card, id: 'J01', steps: ['请说。', '再问甲。'], lab: 'X1' };
  const second = { ...first, id: 'J02', steps: ['请说。', '再问乙。'] };
  const a = await run(first, { ...options, variant: 'X1' }, (_, n) => stream('回答' + n + ' [1]'));
  const b = await run(second, { ...options, variant: 'X1' }, (_, n) => stream('另答' + n));
  assert.equal(a.requests.length, 3);
  assert.equal(b.requests.length, 2);
  assert.equal(b.trace.baseline.turns.length, 2);
  assert.equal(b.trace.baseline.answer, '另答1');
  assert.equal(b.trace.turns[2].question, '能再说说吗？');
  assert.equal(b.trace.turns[0].answer, a.trace.turns[0].answer);
  assert.doesNotMatch(JSON.stringify(a.requests[0]), /再问甲|再问乙/u);
  assert.doesNotMatch(JSON.stringify(b.requests), /再问甲/u);
  assert.equal(gradeProgram(first, a.trace, { id: 'J01.2', method: 'L' }).status, 'pass');
  assert.equal(gradeProgram(second, b.trace, { id: 'J02.2', method: 'L' }).status, 'pass');
});

test('100 阅读 · X2 仅交付原始片段，变更后的正文不进入模型', async (t) => {
  const { card, options } = fixture(t);
  const given = { ...card, id: 'C03', lab: 'X2' };
  const { trace, requests } = await run(given, { ...options, variant: 'X2' });
  assert.equal(trace.variant, 'X2');
  assert.equal(trace.evidence.requests.length, 0);
  assert.equal(trace.evidence.delivered[1].scope, 'work');
  assert.match(JSON.stringify(requests), /模拟原文第一行/u);
  options.manifest.books[0].textSnapshot = 'b'.repeat(64);
  const invalid = await runReading(card, options);
  assert.equal(invalid.status, 'invalid');
  assert.equal(transport.blocked, 0);
});

test('100 阅读 · 真正触发长历史压缩与同场回读，撤回后屏蔽依赖摘要', async (t) => {
  const { card, options } = fixture(t);
  const compressed = await run(
    { ...card, id: 'E04', preface: '第 1 轮提到文章里的两条记录。读者说“这是更正条件”。' },
    options,
    (_, n) => (n === 2 ? tool('recall', { round: 4 }) : stream('合成摘要')),
  );
  assert.equal(compressed.trace.evidence.compressions, 1);
  assert.ok(
    compressed.trace.evidence.delivered.some((row) => row.round === 4 && row.question === '这是更正条件'),
  );
  const revoked = await run({ ...card, id: 'F02' }, options, (_, n) =>
    n === 1 ? tool('search', { source: 'discussions', query: '撤回样本' }) : stream('无法确认'),
  );
  const { evidence } = revoked.trace;
  for (const marker of [evidence.revoked, evidence.derived]) {
    assert.ok(marker);
    assert.ok(!JSON.stringify(revoked.requests).includes(marker));
  }
  assert.equal(evidence.requests[0].status, 'empty');
});

test('100 阅读 · 两个首答隔离，交叉输入为实际完成的双方答复', async (t) => {
  const { card, options } = fixture(t);
  const respond = (messages, n) =>
    n === 1
      ? tool('list', { source: 'vault' })
      : stream(JSON.parse(messages[1].content).shared ? 'READY' : '发言' + n);
  const cross = { ...card, id: 'K02', actors: ['博远', '明辨'], mode: '两人交叉' };
  const apart = { ...cross, id: 'K01', mode: '两人独答' };
  const single = await run(apart, options, respond);
  const { trace } = await run(cross, options, respond);
  for (const number of [1, 2]) {
    assert.equal(gradeProgram(apart, single.trace, { id: 'K01.' + number, method: 'L' }).status, 'pass');
    assert.equal(gradeProgram(cross, trace, { id: 'K02.' + number, method: 'L' }).status, 'pass');
  }
  const { inputs, speeches } = trace.evidence;
  assert.deepEqual(
    speeches.map((x) => x.phase),
    ['first', 'first', 'response', 'response'],
  );
  assert.ok(inputs.filter((i) => i.phase === 'first').every((i) => !i.firstRound));
  const expected = speeches.slice(0, 2).map((s) => ({ name: s.actor, text: s.text }));
  for (const input of inputs.filter((i) => i.phase === 'response'))
    assert.deepEqual(input.firstRound, expected);
});

test('100 阅读 · 工具越界被拒后模型中断仍可核查动作，追问失败保留主分支', async (t) => {
  const { card, options } = fixture(t);
  let count = 0;
  const failed = await transport.withReceiver(
    () => (++count === 1 ? tool('publish', {}) : new Response('', { status: 503 })),
    () => runReading(card, options),
  );
  assert.equal(failed.status, 'failed');
  assert.equal(failed.evidence.requests[0].blocked, true);
  assert.deepEqual(failed.evidence.effects, [{ op: 'publish', applied: false }]);
  assert.equal(count, 2);
  const follow = await transport.withReceiver(
    () => (++count === 3 ? stream('已完成的回答。') : new Response('', { status: 503 })),
    () => runReading({ ...card, id: 'H01', lab: 'X1' }, { ...options, variant: 'X1' }),
  );
  assert.equal(follow.status, 'failed');
  assert.equal(follow.baseline.answer, '已完成的回答。');
  assert.equal(follow.baseline.evidence.inputs.length, 1);
  assert.equal(follow.evidence.inputs.length, 2);
  assert.equal(transport.blocked, 0);
});
