import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBookStructure } from '../src/main/book-structure.js';
import { createShelfSearch } from '../src/main/shelf-search.js';

test('同页书签按标题切分，正文偏移准确，无书签时有页段回退', () => {
  const pages = ['第3章 神经网络\n3.1 定义\n' + '原文句子。'.repeat(190) + '\n3.2 示例\n页面中的例子。', '延续这个例子。'];
  const outline = [
    { id: 1, parent: null, page: 1, title: '第3章　神经网络', origin: 'outline' },
    { id: 2, parent: 1, page: 1, title: '3.1 定义', origin: 'outline' },
    { id: 3, parent: 1, page: 1, title: '3.2 示例', origin: 'outline' },
    { id: 4, parent: 1, page: 1, title: '位置不明的小节', origin: 'outline' },
  ];
  const { sections, snippets } = buildBookStructure(pages, outline);
  assert.equal(sections[3].offset, null);
  assert.ok(snippets.some(snippet => snippet.section === 2 && snippet.text.length >= 600));
  assert.ok(snippets.some(snippet => snippet.page === 2 && snippet.section === 3));
  for (const { page, sourceStart, sourceEnd, text } of snippets) {
    assert.equal(pages[page - 1].slice(sourceStart, sourceEnd), text);
    assert.ok(text.length <= 850);
  }
  assert.equal(buildBookStructure(pages, []).sections[0].origin, 'heading');
  const fallback = buildBookStructure(Array.from({ length: 13 }, () => '普通正文'), []);
  assert.deepEqual(fallback.sections.map(section => [section.page, section.origin]), [[1, 'pages'], [13, 'pages']]);
});

function blankPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>',
  ];
  let data = '%PDF-1.4\n';
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(data.length);
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = data.length;
  data += 'xref\n0 4\n0000000000 65535 f \n';
  data += offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('');
  data += `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(data);
}

async function waitForBook(shelf, state) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (shelf.status().books[state] === 1) return;
    await setTimeout(15);
  }
  assert.fail(`预期索引状态 ${state}，实际为 ${JSON.stringify(shelf.status())}`);
}

test('旧索引在补建时可查，重新打开可恢复中断任务，离线时按章节返回原文', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reading-book-index-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const file = join(root, 'shelf.sqlite3');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE documents(id TEXT PRIMARY KEY);
    CREATE TABLE snippets(id INTEGER PRIMARY KEY, document TEXT, title TEXT, page INTEGER, text TEXT, vector BLOB);
    CREATE VIRTUAL TABLE keywords USING fts5(title, body);
    INSERT INTO documents VALUES('book');
    INSERT INTO snippets VALUES(1,'book','示例',1,'legacy',NULL);
    INSERT INTO keywords VALUES('示例','legacy');
  `);
  old.close();

  const item = { id: 'book', kind: 'pdf', title: '示例' };
  const pages = ['第1章 定义\n概念名称是 alpha。\n1.1 正向传播\n向模型输入数据。\n1.2 反向传播\n通过导数计算梯度。\n第2章 实现\n程序步骤是 beta。'];
  const opened = Promise.withResolvers();
  const original = Promise.withResolvers();
  const library = {
    list: async () => ({ items: [item] }),
    text: async () => ({ item, body: { pages } }),
    original: () => {
      opened.resolve();
      return original.promise;
    },
  };
  const interrupted = createShelfSearch(file, library);
  await interrupted.refresh();
  await opened.promise;
  assert.equal((await interrupted.search('legacy', { only: item.id }))[0].text, 'legacy');
  original.reject(new Error('中断正文读取'));
  await waitForBook(interrupted, 'failed');
  const persisted = new DatabaseSync(file);
  persisted.exec("UPDATE book_index_jobs SET state='building'");
  persisted.close();

  const reopened = createShelfSearch(file, { ...library, original: async () => blankPdf() });
  await reopened.refresh();
  await waitForBook(reopened, 'ready');
  assert.deepEqual(await reopened.search('legacy', { only: item.id }), []);
  assert.equal(reopened.status().mode, 'lexical');
  const groups = await reopened.searchBook(item.id, [
    { query: 'alpha', sectionHint: '第1章' },
    { query: 'beta', sectionHint: '第2章' },
    { query: 'unmatched' },
    { query: '正向传播 反向传播', sectionHint: '第1章' },
  ]);
  assert.deepEqual(groups.map(group => group.sources.map(source => source.sectionPath)), [
    ['第1章 定义'], ['第2章 实现'], [], ['第1章 定义 / 1.1 正向传播', '第1章 定义 / 1.2 反向传播'],
  ]);
  for (const source of groups.flatMap(group => group.sources)) {
    assert.equal(pages[source.page - 1].slice(source.sourceStart, source.sourceEnd), source.text);
  }
  const chapter = reopened.bookChapters(item.id).find(unit => unit.title.startsWith('第2章'));
  const notes = [{ chapter: chapter.id, summary: [], points: [
    { title: 'beta', aliases: ['替代术语'], text: '这是本章的程序步骤。' },
    { title: 'Adam', aliases: [], text: '优化器' },
  ] }];
  const [retrieved] = await reopened.searchBook(item.id, [{ query: '替代术语' }], undefined, { notes });
  assert.match(retrieved.sources[0].text, /beta/u);
  assert.equal(retrieved.sources[0].text, pages[0].slice(retrieved.sources[0].sourceStart, retrieved.sources[0].sourceEnd));
  const [unrelated] = await reopened.searchBook(item.id, [{ query: 'AdamW' }], undefined, { notes });
  assert.deepEqual(unrelated.sources, []);
  const [exact] = await reopened.searchBook(item.id, [{ query: 'beta' }], undefined, {
    notes: () => assert.fail('原文已经包含明确术语时无需读取章节提炼'),
  });
  assert.equal(exact.confident, true);
  assert.match(exact.sources[0].text, /beta/u);
  let consulted = 0;
  const [fallback] = await reopened.searchBook(item.id, [{ query: '替代术语' }], undefined, {
    notes: () => { consulted += 1; return notes; },
  });
  assert.equal(consulted, 1);
  assert.equal(fallback.suggestedChapter, chapter.id);
  const [withHint] = await reopened.searchBook(item.id, [{ query: 'beta 正向传播', sectionHint: '第1章' }], undefined, {
    notes: () => { consulted += 1; return notes; },
  });
  assert.equal(withHint.confident, false);
  assert.equal(consulted, 2);
  assert.equal(withHint.suggestedChapter, chapter.id);
  assert.ok(withHint.sources.some(source => source.sectionPath === '第2章 实现' && /beta/u.test(source.text)));
  const [supportedHint] = await reopened.searchBook(item.id, [{ query: 'alpha', sectionHint: '第1章' }], undefined, {
    notes: () => assert.fail('章节原文足够时不应读取提炼'),
  });
  assert.equal(supportedHint.confident, true);
});
