import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { addSources, nearAnchor, selectionSource } from '../src/main/domain/evidence.ts';

const item = { id: 'book', title: '海边', kind: 'pdf' };
const body = {
  pages: ['风起。\n我看见\n灯塔\n', '亮起\n了。海面很暗。', '另一页。'],
  ocrPages: { 2: [] },
};
const selection = {
  page: 1,
  text: '我看见灯塔\n亮起\n了。',
  pdfRanges: [
    { page: 1, start: 3, end: 8 },
    { page: 2, start: 0, end: 5 },
  ],
  highlighted: true,
};

test('077 AC-2 跨页标记重开和重复提交只留一条，两侧位置随单一引用保留', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'reading-pdf-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = { text: async () => ({ item, body }) };
  const host = () => createDiscussions({ library, store: createDiscussionStore(root) });
  const anchor = { ...selection, sourcePrefix: '风起。', sourceSuffix: '海面很暗。' };
  const first = await host().create(item.id, anchor);
  const saved = await host().create(item.id, selection);
  assert.equal(first.id, saved.id);
  assert.deepEqual(saved.anchor, { ...selection, scope: 'selection', scroll: 0 });
  assert.equal((await createDiscussionStore(root).list(item.id)).length, 1);
  assert.equal(nearAnchor(body, saved.anchor), selection.text);
  const turn = { sources: [] };
  const source = selectionSource(item, saved.anchor);
  assert.deepEqual(
    addSources(turn, [source, structuredClone(source)]).map((s) => s.number),
    [1, 1],
  );
  assert.deepEqual(turn.sources[0].pdfRanges, selection.pdfRanges);
  const single = await host().create(item.id, {
    text: '我看见灯塔',
    page: 1,
    start: 3,
    end: 8,
    highlighted: true,
  });
  assert.notEqual(single.id, first.id);
  assert.equal(single.anchor.pdfRanges, undefined);
});

test('077 AC-4 宿主拒绝错误页组、伪造或截断的片段，不写入半条记录', async () => {
  const library = { text: async (id) => ({ item: id === item.id ? item : { kind: 'web' }, body }) };
  const store = { list: async () => [], create: () => assert.fail('无效选区不应保存') };
  const host = createDiscussions({ library, store });
  const [left, right] = selection.pdfRanges;
  for (const change of [
    { page: 2 },
    { start: 3, end: 8 },
    { scope: 'document' },
    { pdfRanges: [left] },
    { pdfRanges: [right, left] },
    { pdfRanges: [left, right, right] },
    { pdfRanges: [null, right] },
    { pdfRanges: [left, { ...right, page: 3 }] },
    { pdfRanges: [{ ...left, start: 0.5 }, right] },
    { pdfRanges: [{ ...left, end: 7 }, right], text: '我看见灯\n亮起\n了。' },
    { pdfRanges: [left, { ...right, start: 1 }], text: '我看见灯塔\n起\n了。' },
    { pdfRanges: [left, { ...right, end: 100 }] },
    { text: '我看见海浪\n亮起\n了。' },
    { text: selection.text.repeat(400) },
  ]) {
    await assert.rejects(host.create(item.id, { ...selection, ...change }), /跨页|双页/);
  }
  await assert.rejects(host.create('web', selection), /PDF/);
});

test('078 AC-3 第 2 页 OCR 页尾接第 3 页原生页首，重开去重并拒绝跳页、截断和错文', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'reading-pdf-continuation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const next = '　随\n风。未选。';
  const book = { pages: ['前页', '旧。\n潮\n声🌙  \n', next, next], ocrPages: { 2: [] } };
  const library = { text: async () => ({ item, body: book }) };
  const host = () => createDiscussions({ library, store: createDiscussionStore(root) });
  const from = { page: 2, start: 3, end: 8 };
  const to = { page: 3, start: 1, end: 4 };
  const anchor = { page: 2, text: '潮\n声🌙\n随风。', pdfRanges: [from, to], highlighted: true, scroll: 95 };
  const saved = await host().create(item.id, anchor);
  const reopened = await host().create(item.id, { ...anchor, scroll: 0 });
  assert.equal(reopened.id, saved.id);
  assert.deepEqual(reopened.anchor, { ...anchor, scope: 'selection' });
  assert.equal(nearAnchor(book, reopened.anchor), anchor.text);
  for (const change of [
    { pdfRanges: [from, { ...to, page: 4 }] },
    { pdfRanges: [{ ...from, end: 6 }, to], text: '潮\n声\n随风。' },
    { pdfRanges: [{ ...from, start: 7 }, to], text: '\uDF19\n随风。' },
    { pdfRanges: [from, { ...to, start: 2 }], text: '潮\n声🌙\n风。' },
    { text: '潮\n声🌙\n逆风。' },
  ]) {
    await assert.rejects(host().create(item.id, { ...anchor, ...change }), /跨页/);
  }
  const records = await createDiscussionStore(root).list(item.id);
  assert.deepEqual(
    records.map((record) => record.id),
    [saved.id],
  );
});

test('078 AC-2 跨屏预算包含页间换行，恰好 4000 可存，多一个字符也不截断保存', async () => {
  const tail = '潮'.repeat(3998);
  const library = { text: async () => ({ item, body: { pages: ['前页', tail, '涌起'] } }) };
  const written = [];
  const store = { list: async () => [], create: (_id, anchor) => written.push(anchor.text) };
  const host = createDiscussions({ library, store });
  const save = (head) =>
    host.create(item.id, {
      page: 2,
      highlighted: true,
      text: tail + '\n' + head,
      pdfRanges: [
        { page: 2, start: 0, end: tail.length },
        { page: 3, start: 0, end: head.length },
      ],
    });
  await save('涌');
  await assert.rejects(save('涌起'), /过长|4000/);
  assert.deepEqual(written, [tail + '\n涌']);
});

test('078 AC-1 仅可停在完整独立数字页脚之前，不能遗漏正文或行内数字', async () => {
  const book = { pages: ['前页', '海\n风\n30\n', '吹来。'] };
  const library = { text: async () => ({ item, body: book }) };
  const store = { list: async () => [], create: (_id, anchor) => anchor };
  const host = createDiscussions({ library, store });
  const save = (tail) =>
    host.create(item.id, {
      page: 2,
      highlighted: true,
      text: tail + '\n吹来',
      pdfRanges: [
        { page: 2, start: 0, end: tail.length },
        { page: 3, start: 0, end: 2 },
      ],
    });
  assert.equal((await save('海风')).text, '海风\n吹来');
  assert.equal((await save('海风30')).text, '海风30\n吹来');
  await assert.rejects(save('海风3'), /跨页/);
  await assert.rejects(save('海'), /跨页/);
  for (const tail of ['海风30', '海风\n余文', '海风\n3 0', '海风\n123456']) {
    book.pages[1] = tail;
    await assert.rejects(save('海风'), /跨页/);
  }
});
