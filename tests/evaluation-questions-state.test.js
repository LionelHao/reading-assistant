import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewIO } from '../evals/questions/state.js';

const data = {
  suite: '040',
  hash: '0'.repeat(64),
  volume: 'development',
  cases: ['E01', 'E02', 'I25'].map((id, i) => ({
    id,
    proof: String(i + 1).repeat(64),
    family: id.startsWith('E') ? 'E-01' : 'I-25',
    steps: ['📚新书与旧书'],
  })),
};
const fields = (q) => [
  { path: 'all', raw: '' },
  { path: 'steps[0]', raw: q.steps[0] },
];
const io = createReviewIO(data, fields);
const empty = () => ({ id: 'E01', tab: 0, keep: [], notes: [], drafts: [] });
const whole = { id: 'E01', kind: 'change', path: 'all', quote: '', start: 0 };
const body = '请明确“旧书”的含义。';
const selected = { ...whole, path: 'steps[0]', quote: '旧书', start: 5, body };
function example() {
  return {
    ...empty(),
    tab: 2,
    keep: ['I25'],
    notes: [
      { ...selected, key: 1, chosen: true },
      { ...whole, id: 'E02', key: 2, kind: 'remove', chosen: false, body: '暂不交接' },
    ],
    drafts: [{ ...selected, body: '仍在编辑', editing: 1 }],
  };
}
const backup = () => JSON.parse(JSON.stringify(io.pack(example())));

test('043 AC-4 空进度、已保存批注、空白草稿及未提交的编辑均可续审', () => {
  const initial = empty();
  assert.deepEqual(io.unpack(io.pack(initial)), initial);
  assert.deepEqual(io.unpack(backup()), example());
  const withDraft = { ...initial, drafts: [{ ...whole, id: 'E02', editing: 0, body: '' }] };
  const file = io.pack(withDraft);
  assert.deepEqual(Object.keys(file.proofs).sort(), ['E01', 'E02']);
  assert.deepEqual(io.unpack(file), withDraft);
  assert.throws(() => io.handoff(initial), /勾选/u);
});

test('043 AC-4 交接只含勾选意见和对应锚点，保留原始文字，拒绝混用备份与复核票', () => {
  const source = example();
  source.notes[0].body = '</script><script>alert(1)</script>';
  const packet = io.handoff(source);
  assert.deepEqual(packet, {
    format: 'question-review-notes/v1',
    suite: '040',
    volume: 'development',
    hash: data.hash,
    notes: [{ ...selected, body: source.notes[0].body, proof: data.cases[0].proof, family: 'E-01' }],
  });
  assert.throws(() => io.unpack(packet));
  assert.throws(() => io.unpack({ reviewer: 'A', votes: [], preferences: [] }));
  source.notes[0].chosen = false;
  assert.throws(() => io.handoff(source), /勾选/u);
  source.notes[1].chosen = true;
  assert.equal(io.handoff(source).notes[0].kind, 'remove');
});

test('043 AC-4 卷别、题集、题号与各关联题目指纹必须匹配，拒绝多余字段', () => {
  for (const mutate of [
    (f) => (f.format = 'review'),
    (f) => (f.volume = 'reserved'),
    (f) => (f.suite = '030'),
    (f) => (f.hash = 'f'.repeat(64)),
    (f) => (f.proofs.E02 = f.proofs.E01),
    (f) => delete f.proofs.I25,
    (f) => (f.proofs.E25 = f.proofs.E01),
    (f) => (f.snapshot.id = 'constructor'),
    (f) => (f.snapshot.keep[0] = 'E25'),
    (f) => (f.snapshot.notes[0].id = 'E25'),
    (f) => (f.snapshot.drafts[0].id = 'E25'),
    (f) => (f.snapshot.tab = '2'),
    (f) => (f.snapshot.id = 'I25'),
    (f) => (f.snapshot.drafts = null),
    (f) => (f.snapshot.keep = ['I25', 'I25']),
    (f) => (f.snapshot.keep = ['E01']),
    (f) => (f.snapshot.notes[0].action = 'execute'),
    (f) => (f.snapshot.notes[0] = { ...f.snapshot.notes[0], ['__proto__']: { x: 1 } }),
  ]) {
    const file = backup();
    mutate(file);
    assert.throws(() => io.unpack(file), Error, String(mutate));
  }
});

test('043 AC-4 选文精确校验 UTF-16 偏移、类型、编辑归属及重复编号', () => {
  for (const mutate of [
    (s) => (s.notes[0].path = 'steps[1]'),
    (s) => (s.notes[0].path = 'all'),
    (s) => (s.notes[0].start = 4),
    (s) => (s.notes[0].start = '5'),
    (s) => (s.notes[0].quote = '新书'),
    (s) => (s.notes[1].start = 1),
    (s) => (s.notes[0].kind = 'remove'),
    (s) => (s.notes[0].kind = 'delete'),
    (s) => (s.notes[0].chosen = 'false'),
    (s) => (s.notes[0].key = 2),
    (s) => (s.notes[1].key = 0),
    (s) => (s.notes[0].body = ' '.repeat(3)),
    (s) => (s.notes[0].body = '题'.repeat(601)),
    (s) => s.notes.push({ ...s.notes[1], key: 3 }),
    (s) => (s.drafts[0].editing = 2),
    (s) => (s.drafts[0].editing = 9),
    (s) => s.drafts.push(s.drafts[0]),
  ]) {
    const state = example();
    mutate(state);
    assert.throws(() => io.pack(state), Error, String(mutate));
    assert.throws(() => io.handoff(state), Error, String(mutate));
  }
});
