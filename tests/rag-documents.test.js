import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectDocuments, toDocuments } from '../src/main/ai/rag/documents.ts';
import { Document } from '@langchain/core/documents';

test('仅载入指定的项目文件，拒绝链接和未列出的资料', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rag-pages-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs/validation'), { recursive: true });
  for (const file of ['.env', 'docs/validation/personal.md', 'private.md'])
    writeFileSync(join(root, file), 'private');
  writeFileSync(join(root, 'README.md'), '# 入口\n示例\n');
  const [doc, ...others] = projectDocuments(root);
  assert.ok(doc instanceof Document);
  assert.equal(doc.metadata.source, 'README.md');
  assert.equal(doc.metadata.title, '入口');
  assert.equal(doc.pageContent, '# 入口\n示例\n');
  assert.equal(others.length, 0);
  symlinkSync(join(root, 'private.md'), join(root, 'AGENTS.md'));
  assert.throws(() => projectDocuments(root), /普通文件/);
});

test('空页不改变 PDF 原页码，同一版共用哈希，正文变动更新整份版本', () => {
  const pdf = { source: 'book-1', title: '示例', kind: 'pdf', pages: ['甲', '  ', '乙'] };
  const docs = toDocuments(pdf);
  assert.deepEqual(
    docs.map((d) => d.metadata.page),
    [1, 3],
  );
  const version = docs[0].metadata.version;
  assert.match(version, /^[0-9a-f]{64}$/);
  assert.equal(docs[1].metadata.version, version);
  assert.equal(toDocuments(pdf)[0].metadata.version, version);
  assert.notEqual(toDocuments({ ...pdf, pages: ['甲', '丙', '乙'] })[0].metadata.version, version);
  assert.throws(() => toDocuments({ ...pdf, pages: [null] }));
});

test('网页、TXT 和 EPUB 保留原文空白，空正文没有证据', () => {
  for (const kind of ['web', 'txt', 'epub']) {
    const item = { source: 'item-2', title: '示例', kind, text: '  甲\n' };
    const [doc] = toDocuments(item);
    assert.equal(doc.metadata.page, null);
    assert.equal(doc.pageContent, item.text);
    assert.deepEqual(toDocuments({ ...item, text: ' ' }), []);
  }
});
