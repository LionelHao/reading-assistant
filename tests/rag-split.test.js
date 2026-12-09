import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { Document } from '@langchain/core/documents';

function page(pageContent, metadata = {}) {
  return new Document({
    pageContent,
    metadata: {
      source: 'docs/example.md',
      title: '示例',
      kind: 'markdown',
      page: null,
      version: createHash('sha256').update(pageContent).digest('hex'),
      ...metadata,
    },
  });
}

test('默认按 700 个 UTF-16 码元切片，保留 150 个重叠码元和重复原文的实际位置', () => {
  const original = page('甲'.repeat(1300));
  const chunks = splitDocuments([original]);
  assert.deepEqual(
    chunks.map(({ metadata: { start, end } }) => [start, end]),
    [
      [0, 700],
      [550, 1250],
      [1100, 1300],
    ],
  );
  for (const { pageContent, metadata } of chunks) {
    assert.equal(original.pageContent.slice(metadata.start, metadata.end), pageContent);
  }
  assert.equal(new Set(chunks.map((chunk) => chunk.id)).size, 3);
  assert.deepEqual(splitDocuments([original]), chunks);
  assert.deepEqual(splitDocuments([original, original]), chunks);
});

test('优先在段落边界切分，保留空行、缩进和从 1 开始的行号', () => {
  const original = page('  一二三四\r\n\r\n五六七八\n九十');
  const [first, second] = splitDocuments([original], { size: 15, overlap: 0 });
  assert.equal(first.pageContent, '  一二三四\r\n\r\n');
  assert.deepEqual(first.metadata, { ...original.metadata, start: 0, end: 10, lineStart: 1, lineEnd: 2 });
  assert.equal(second.pageContent, '五六七八\n九十');
  assert.deepEqual(second.metadata, { ...original.metadata, start: 10, end: 17, lineStart: 3, lineEnd: 4 });
  assert.equal(splitDocuments([page(' \n\t')]).length, 0);
});

test('来源、版本或 PDF 页变化都会生成新的 ID，每页独立定位', () => {
  const text = '同一段正文';
  const first = page(text, { source: 'a.pdf', kind: 'pdf', page: 1 });
  const pages = [
    first,
    page(text, { ...first.metadata, page: 2 }),
    page(text, { ...first.metadata, source: 'b.pdf' }),
    page(text, { ...first.metadata, version: '0'.repeat(64) }),
  ];
  const chunks = splitDocuments(pages);
  assert.equal(chunks.length, pages.length);
  assert.equal(new Set(chunks.map((chunk) => chunk.id)).size, pages.length);
  for (const [i, chunk] of chunks.entries()) {
    assert.ok(chunk instanceof Document);
    assert.match(chunk.id, /^[0-9a-f]{64}$/);
    assert.equal(chunk.pageContent, text);
    assert.deepEqual(chunk.metadata, {
      ...pages[i].metadata,
      start: 0,
      end: text.length,
      lineStart: 1,
      lineEnd: 1,
    });
  }
});

test('切片末尾和重叠起点都不会拆开代理对，极限重叠也能覆盖整页', () => {
  const original = page('甲📚乙📘📕丙丁📖');
  for (let size = 2; size <= 6; size++) {
    for (let overlap = 0; overlap < size; overlap++) {
      let covered = 0;
      let previous = -1;
      for (const {
        pageContent,
        metadata: { start, end },
      } of splitDocuments([original], { size, overlap })) {
        assert.ok(start > previous && start <= covered);
        assert.ok(pageContent.isWellFormed() && pageContent.length <= size);
        assert.equal(original.pageContent.slice(start, end), pageContent);
        previous = start;
        covered = end;
      }
      assert.equal(covered, original.pageContent.length);
    }
  }
});

test('拒绝不能容纳代理对、无法推进或非整数的分片参数', () => {
  for (const [size, overlap] of [
    [1, 0],
    [5, 5],
    [5, 6],
    [5, -1],
    [5.5, 1],
    [5, NaN],
    [Infinity, 1],
  ]) {
    assert.throws(() => splitDocuments([], { size, overlap }), RangeError);
  }
});
