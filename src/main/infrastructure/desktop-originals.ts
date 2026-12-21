import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

type Book = { id: string; kind: string; filename: string };

function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

function fileName({ filename, kind }: Book, number: number) {
  const name = basename(filename);
  const ext = extname(name);
  const suffix =
    (number === 1 ? '' : ' (' + number + ')') + (ext.toLowerCase() === '.' + kind ? ext : '.' + kind);
  const stem = basename(name, ext)
    .replace(/[\p{Cc}:/\\]/gu, '_')
    .replace(/^[.\s]+/u, '');
  let result = '';
  let bytes = Buffer.byteLength(suffix);
  for (const char of stem) {
    bytes += Buffer.byteLength(char);
    if (bytes > 255) break;
    result += char;
  }
  return (result || '原件') + suffix;
}

async function matches(path: string, book: Book) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256').update(book.kind).update('\0');
    for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes);
    return hash.digest('hex') === book.id;
  } finally {
    await handle.close();
  }
}

/** Publish a verified, independent copy. Never replace a file the reader may have edited. */
export async function saveDesktopOriginal(desktop: string, source: string, book: Book) {
  if (!['pdf', 'epub', 'txt'].includes(book.kind) || !/^[a-f0-9]{64}$/.test(book.id)) {
    throw new Error('无效的原件类型或版本。');
  }
  const original = await lstat(source);
  if (!original.isFile() || !original.size) throw new Error('缺少书架原件。');
  const folder = join(desktop, '阅读助理原件');
  try {
    await mkdir(folder, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
  }
  if (!(await lstat(folder)).isDirectory()) throw new Error('桌面原件目录不可用。');

  // Only the private staging file is linked, never the library's original.
  const draft = join(folder, '.' + randomUUID() + '.tmp');
  await copyFile(source, draft, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  try {
    if (!(await matches(draft, book))) throw new Error('书架原件与资料版本不符。');
    for (let number = 1; number <= 10000; number++) {
      const target = join(folder, fileName(book, number));
      try {
        await link(draft, target);
        return target;
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
      }
      const existing = await lstat(target);
      if (
        existing.isFile() &&
        existing.size === original.size &&
        (existing.dev !== original.dev || existing.ino !== original.ino) &&
        (await matches(target, book))
      ) {
        return target;
      }
    }
    throw new Error('桌面同名文件过多。');
  } finally {
    await unlink(draft);
  }
}
