import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLibrary } from '../src/main/library.js';

test('沿用旧版进度，标星和删除只处理本机书架副本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reading-shelf-test-'));
  try {
    const path = join(root, 'older.txt');
    const next = join(root, 'newer.txt');
    await writeFile(path, '原始文件需要保留。');
    await writeFile(next, '另一份资料有独立阅读位置。');
    const store = join(root, 'library');
    const library = createLibrary(store);
    const { item: older } = await library.addFile(path);
    const { item: newer } = await library.addFile(next);
    await writeFile(join(store, 'reading-state.json'), JSON.stringify({
      active: older.id, locations: { [older.id]: { page: 1, scroll: 95, selection: '' } },
    }));
    assert.equal((await library.get(older.id)).location.scroll, 95);
    assert.deepEqual((await library.list()).starred, []);
    await library.setStarred(older.id, true);
    await library.saveLocation(newer.id, { page: 1, scroll: 75, progress: 30 });
    await library.saveLocation(older.id, { page: 1, scroll: 95, progress: 40 });
    const reopened = createLibrary(store);
    assert.deepEqual((await reopened.list()).starred, [older.id]);

    const deletion = reopened.remove(older.id);
    const delayedScroll = reopened.saveLocation(older.id, { page: 1, scroll: 150 });
    await Promise.all([deletion, delayedScroll]);
    const shelf = await reopened.list();
    assert.deepEqual(shelf.items.map(item => item.id), [newer.id]);
    assert.deepEqual(shelf.starred, []);
    assert.equal(shelf.locations[older.id], undefined);
    assert.equal(shelf.active, newer.id);
    assert.equal(shelf.locations[newer.id].progress, 30);
    assert.equal(await readFile(path, 'utf8'), '原始文件需要保留。');
    await assert.rejects(reopened.get(older.id), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('扫描表格的文字和坐标可离线回读，旧书补识别保留页码和原件', {
  skip: process.platform !== 'darwin',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'reading-scan-test-'));
  try {
    const path = new URL('./fixtures/scanned-table.pdf', import.meta.url);
    const library = createLibrary(root);
    const progress = [];
    const { item } = await library.addFile(fileURLToPath(path), page => progress.push(page));
    assert.deepEqual(progress, [1, 3]);
    const { body } = await library.get(item.id);
    assert.match(body.pages[0], /扫描版测试/);
    const cell = body.ocrPages[1].find(line => line.text === '128');
    assert.ok(cell && cell.x > 0.35 && cell.x < 0.45 && cell.y > 0.4 && cell.y < 0.5);
    assert.equal(body.pages[1], 'Existing native text.');
    assert.equal(body.ocrPages[2], undefined);
    assert.deepEqual(body.ocrPages[3], []);
    const original = await readFile(path);
    assert.deepEqual(await library.original(item.id), original);
    await library.saveLocation(item.id, { page: 2, scroll: 90 });
    assert.equal((await library.addFile(fileURLToPath(path), () => assert.fail('不应重复识别'))).duplicate, true);

    // Restore the old disk representation of a mixed PDF.
    const bodyPath = join(root, 'documents', item.id, 'body.json');
    await writeFile(bodyPath, JSON.stringify({ pages: ['', body.pages[1], ''] }));
    const reopened = createLibrary(root);
    const [reader, indexer] = await Promise.all([reopened.get(item.id), reopened.text(item.id)]);
    assert.match(reader.body.pages[0], /扫描版测试/);
    assert.deepEqual(reader.body, indexer.body);
    assert.equal(reader.location.page, 2);
    assert.deepEqual(reader.bytes, original);
    assert.deepEqual(JSON.parse(await readFile(bodyPath)), reader.body);
    const next = await createLibrary(root).get(item.id, () => assert.fail('不应重复识别'));
    assert.deepEqual(next.body.ocrPages, reader.body.ocrPages);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
