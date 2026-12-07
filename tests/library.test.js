import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
