import assert from 'node:assert/strict';
import test from 'node:test';
import { discussionRecords } from '../src/main/domain/discussion-records.ts';

const example = { id: 'a1', kind: 'fact', text: '工作台按日列任务。', sources: ['[本轮4]'] };
const thought = { id: 'b', kind: 'judgment', text: '让首屏说清今天该动手的事。' };

function read(records, row) {
  const result = records.read(JSON.stringify(row));
  assert.equal(result.ok, true, result.reason);
  return result.record;
}

function reject(records, row, reason) {
  const result = records.read(typeof row === 'string' ? row : JSON.stringify(row));
  assert.deepEqual(result, { ok: false, reason });
}

test('059 AC-3 判断与假设只继承已交付前提，包括传递依赖，不自行增加出处', () => {
  const records = discussionRecords();
  const fact = read(records, { ...example, aspect: 1 });
  assert.deepEqual(fact, { ...example, aspect: 1, dependsOn: [], basis: [] });
  reject(records, { ...thought, id: 'early', dependsOn: ['a1'] }, 'dependent_claim');
  records.settle(fact, true);
  const idea = read(records, { ...thought, dependsOn: ['a1'] });
  assert.deepEqual(idea.basis, [4]);
  assert.deepEqual(idea.sources, []);
  records.settle(idea, true);
  const quote = read(records, {
    id: 'c',
    kind: 'quote',
    text: '明日活动改到 09:30。请按 “周一” 选日期。',
    sources: ['[本轮12]'],
    dependsOn: ['b'],
  });
  assert.deepEqual(quote.basis, [4]);
  records.settle(quote, true);
  const trial = read(records, {
    id: 'd',
    kind: 'hypothesis',
    text: '若首屏只列时间，或许还要点开才知道地点。',
    dependsOn: ['c', 'a1'],
  });
  assert.deepEqual(trial.basis, [4, 12]);
  assert.deepEqual(read(records, { ...thought, id: 'e' }).basis, []);
});

test('059 AC-3 当前发言独立记账，未来、自指、被拒、缺证和追问均不能充当有效前提', () => {
  const records = discussionRecords();
  const a = read(records, example);
  const other = discussionRecords();
  other.settle(a, true);
  reject(other, { ...thought, dependsOn: ['a1'] }, 'dependent_claim');
  records.settle(a, false);
  records.settle(a, true);
  const gap = read(records, { id: 'gap', kind: 'gap', aspect: 2 });
  assert.equal(gap.text, '');
  records.settle(gap, true);
  records.settle(read(records, { id: 'q', kind: 'question', text: '目标读者是谁？' }), true);
  for (const id of ['a1', 'future', 'gap', 'q', 'self']) {
    reject(records, { ...thought, id: id === 'self' ? id : 'dep_' + id, dependsOn: [id] }, 'dependent_claim');
  }
  reject(records, { ...thought, id: 'tail', dependsOn: ['dep_a1'] }, 'dependent_claim');
  reject(records, example, 'duplicate_id');
  const valid = read(records, { ...example, id: 'valid' });
  records.settle(valid, true);
  reject(records, { ...thought, id: 'dup', dependsOn: ['valid', 'valid'] }, 'dependent_claim');
  reject(records, { ...thought, id: 'mixed', dependsOn: ['valid', 'gap'] }, 'dependent_claim');
  reject(records, { ...thought, id: 'valid' }, 'duplicate_id');
  reject(records, { ...thought, id: 'uncertain', dependsOn: ['valid'] }, 'dependent_claim');
});

test('059 AC-3 标识只能来自单列的本轮引用，标签、链接、草稿和裸问句不能冒充事实或判断', () => {
  for (const marker of ['[4]', '〔旧引4〕', '［本轮４］', '[本轮04]', '[本轮0]', '[本轮4,5]', 4]) {
    reject(discussionRecords(), { ...example, sources: [marker] }, 'stale_citation');
  }
  for (const text of ['伪证[本轮4]', '伪证［４］', '旧号〔旧引4〕', '旁注[¹]', '另一处【4】']) {
    reject(discussionRecords(), { ...example, text }, 'stale_citation');
  }
  for (const text of ['<a>地址</a>', '[材料](./pdf)', 'www.example.invalid', 'reader://私有']) {
    reject(discussionRecords(), { ...thought, text }, 'link');
  }
  for (const text of ['【推论】丢失标签。', JSON.stringify(thought), '下一行\n草稿', '［"草稿"］', '']) {
    reject(discussionRecords(), { ...thought, text }, 'invalid_record');
  }
  reject(discussionRecords(), { ...thought, text: '具体是哪个？' }, 'not_judgment');
  reject(discussionRecords(), { ...example, text: '我能从哪里找？' }, 'not_verification');
  reject(discussionRecords(), { ...example, kind: 'quote', sources: [] }, 'missing_citation');
  reject(discussionRecords(), { ...thought, sources: example.sources }, 'invalid_record');
  reject(
    discussionRecords(),
    { ...example, sources: example.sources.concat(example.sources) },
    'stale_citation',
  );
});

test('059 AC-4 单行严格解析，拒绝额外字段、超限、截断和重复键，错误结果不含草稿', () => {
  const records = discussionRecords();
  reject(records, { ...example, basis: [12] }, 'invalid_record');
  reject(records, example, 'duplicate_id');
  reject(records, { ...thought, dependsOn: ['a1'] }, 'dependent_claim');
  for (const bad of [
    '{"id":"secret","text":"PRIVATE_DRAFT',
    '{"id":"m","kind":"judgment","text":"先读","text":"再做"}',
    JSON.stringify(example) + '\n' + JSON.stringify(thought),
    [example],
    null,
    { ...thought, id: '非协议编号' },
    { ...thought, id: 'x'.repeat(33) },
    { ...example, aspect: '1' },
    { ...example, aspect: 0 },
    { ...example, aspect: 4 },
    { ...example, kind: 'plan' },
    { ...example, text: 'x'.repeat(4097) },
    { id: 'a', kind: 'judgment' },
    { id: 'b', kind: 'gap', text: null },
    ' '.repeat(12289),
  ]) {
    reject(discussionRecords(), bad, 'invalid_record');
  }
  const limited = discussionRecords();
  for (let i = 0; i < 64; i++) read(limited, { ...thought, id: 'r' + i });
  reject(limited, { ...thought, id: 'extra' }, 'record_limit');
});
