import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mockDraft, mockReflection } from '../src/main/ai/rag/reflection.ts';

const input = {
  question: '如何修改导出目录？',
  sources: [
    { number: 1, text: '历史编号 [12]。在设置中修改导出目录。' },
    { number: 2, text: '系统支持深色主题。' },
  ],
};
const success = { relevant: true, grounded: true, citationSupport: true };
const reject = { relevant: false, grounded: false, citationSupport: false };

test('第 15 课 · 模拟草稿只从首条选相关原文，忽略旧编号，逐字核对引用', () => {
  const draft = mockDraft(input);
  assert.equal(draft, '在设置中修改导出目录。 [1]');
  assert.deepEqual(mockReflection(input, draft), success);
  assert.deepEqual(mockReflection(input, draft.replace('[1]', '【１】')), success);
  assert.equal(mockDraft({ ...input, sources: [] }), '');
  assert.equal(mockDraft({ ...input, sources: [...input.sources].reverse() }), '');
});

test('第 15 课 · 错引、幻觉和无关摘录分别判定，编号合法不代表有依据', () => {
  assert.deepEqual(mockReflection(input, '在设置中修改导出目录。[2]'), {
    ...success,
    citationSupport: false,
  });
  assert.deepEqual(mockReflection(input, '在账户页面修改导出目录。[1]'), { ...reject, relevant: true });
  assert.deepEqual(mockReflection(input, '系统支持深色主题。[2]'), { ...success, relevant: false });
  assert.deepEqual(
    mockReflection({ ...input, question: '如何用 EXPORT_PATH 修改导出目录？' }, '在设置中修改导出目录。[1]'),
    { ...success, relevant: false },
  );
});

test('第 15 课 · 非单段格式不能通过反思，长句摘录不越过百个码点', () => {
  for (const draft of [
    '[1]',
    '。 [1]',
    '修改导出目录',
    '修改导出目录[1][2]',
    '修改\n导出目录[1]',
    '修改导出目录[0]',
  ])
    assert.deepEqual(mockReflection(input, draft), reject);
  const text = '🌊'.repeat(215) + '修改导出目录。';
  const sample = { ...input, sources: [{ number: 1, text }] };
  const draft = mockDraft(sample);
  assert.ok(Array.from(draft).length <= 104);
  assert.ok(draft.isWellFormed());
  assert.deepEqual(mockReflection(sample, draft), success);
});
