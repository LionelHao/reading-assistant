import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeEpub } from '../scripts/fixtures/epub.js';
import { createLibrary } from '../src/main/library.js';
import { saveDesktopOriginal } from '../src/main/infrastructure/desktop-originals.ts';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'reading-originals-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const desktop = join(root, 'Desktop');
  await mkdir(desktop);
  const library = createLibrary(join(root, 'library'), { desktop });
  return { root, desktop, folder: join(desktop, '阅读助理原件'), library };
}

test('083 原始编码、EPUB 和 PDF 字节完整，删书与桌面文件独立', async (t) => {
  const { root, folder, library } = await setup(t);
  await writeFile(join(root, '稿.TXT'), Buffer.from([0xff, 0xfe, 0x66, 0x4e]));
  await writeEpub(join(root, '书.epub'));
  await writeFile(
    join(root, '扫描.pdf'),
    await readFile(new URL('./fixtures/scanned-table.pdf', import.meta.url)),
  );
  for (const name of ['稿.TXT', '书.epub', '扫描.pdf']) {
    const file = join(root, name);
    const { item } = await library.addFile(file);
    const copy = join(folder, name);
    assert.notEqual((await stat(copy)).ino, (await stat(library.originalPath(item.id))).ino);
    await library.remove(item.id);
    assert.deepEqual(await readFile(copy), await readFile(file));
  }
});

test('083 并发、改名重导和同名异文不覆盖，用户改过的副本保留', async (t) => {
  const { root, folder, library } = await setup(t);
  const file = join(root, '稿.txt');
  await writeFile(file, '第一版');
  const imports = await Promise.all([library.addFile(file), library.addFile(file)]);
  assert.equal(imports.filter((x) => x.duplicate).length, 1);
  assert.deepEqual(await readdir(folder), ['稿.txt']);
  await writeFile(join(root, '改名.txt'), '第一版');
  assert.equal((await library.addFile(join(root, '改名.txt'))).duplicate, true);
  await writeFile(file, '第二版');
  const { item } = await library.addFile(file);
  assert.deepEqual((await readdir(folder)).sort(), ['稿 (2).txt', '稿.txt']);
  await writeFile(join(folder, '稿 (2).txt'), '手改版');
  assert.equal((await library.original(item.id)).toString(), '第二版');
  await library.addFile(file);
  await library.addFile(file);
  for (const [name, expected] of [
    ['稿.txt', '第一版'],
    ['稿 (2).txt', '手改版'],
    ['稿 (3).txt', '第二版'],
  ]) {
    assert.equal(await readFile(join(folder, name), 'utf8'), expected);
  }
  assert.equal((await readdir(folder)).length, 3);
});

test('083 网页和导入失败不触碰桌面，受阻后可重导补存，不跟随链接', async (t) => {
  const { root, desktop, folder, library } = await setup(t);
  const file = join(root, '文章.txt');
  await library.addArticle({ title: '网页', finalUrl: 'https://example.org/', text: '文章' });
  await writeFile(file, '');
  await assert.rejects(library.addFile(file));
  assert.deepEqual(await readdir(desktop), []);
  const other = join(root, 'other');
  await mkdir(other);
  await symlink(other, folder);
  await writeFile(file, '第一版');
  const result = await library.addFile(file);
  assert.equal(result.desktopCopyFailed, true);
  assert.equal((await library.original(result.item.id)).toString(), '第一版');
  assert.deepEqual(await readdir(other), []);
  await rename(folder, join(root, 'moved'));
  await mkdir(folder);
  await symlink(file, join(folder, '文章.txt'));
  assert.deepEqual(await library.addFile(file), { item: await library.info(result.item.id), duplicate: true });
  assert.equal(await readFile(join(folder, '文章 (2).txt'), 'utf8'), '第一版');
  assert.equal(await readFile(file, 'utf8'), '第一版');
});

test('083 旧书架直接补存，校验资料版本，拒绝错误来源和损坏的原件', async (t) => {
  const { root, desktop, folder } = await setup(t);
  const library = createLibrary(join(root, 'library'));
  const file = join(root, '书.txt');
  await writeFile(file, '书稿');
  const { item } = await library.addFile(file);
  assert.deepEqual(await readdir(desktop), []);
  const source = library.originalPath(item.id);
  await assert.rejects(saveDesktopOriginal(desktop, source, { ...item, kind: 'web' }));
  const target = await saveDesktopOriginal(desktop, source, { ...item, filename: '../书.txt' });
  assert.equal(target, join(folder, '书.txt'));
  await writeFile(source, '损坏');
  await assert.rejects(saveDesktopOriginal(desktop, source, item), /版本/);
  assert.deepEqual(await readdir(folder), ['书.txt']);
  assert.equal(await readFile(target, 'utf8'), '书稿');
});
