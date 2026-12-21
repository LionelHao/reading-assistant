import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bitmapType } from './bitmap.ts';

const maxBytes = 1024 * 1024;

function typeOf(bytes: Buffer) {
  return bitmapType(bytes) || (bytes.toString('latin1', 4, 12) === 'ftypavif' ? 'avif' : undefined);
}

function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

// A separate file keeps the original HTML, citation offsets and phone snapshot intact.
export async function saveWebCover(base: string, bytes: unknown) {
  if (!Buffer.isBuffer(bytes) || bytes.length > maxBytes || !typeOf(bytes)) return false;
  if (!(await lstat(base)).isDirectory()) throw new Error('网页目录无效。');
  const temp = join(base, '.web-cover-' + randomUUID());
  await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
  try {
    await link(temp, join(base, 'web-cover'));
    return true;
  } catch (error) {
    if (hasCode(error, 'EEXIST')) return false;
    throw error;
  } finally {
    await unlink(temp);
  }
}

export async function readWebCover(base: string) {
  if (!(await lstat(base)).isDirectory()) return null;
  try {
    const file = await open(
      join(base, 'web-cover'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes) return null;
      const bytes = await file.readFile();
      const type = typeOf(bytes);
      return type && bytes.length === stat.size
        ? 'data:image/' + type + ';base64,' + bytes.toString('base64')
        : null;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ELOOP')) return null;
    throw error;
  }
}
