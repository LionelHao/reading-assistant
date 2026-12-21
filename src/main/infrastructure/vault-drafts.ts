import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function vaultDrafts(home: string) {
  const folder = join(home, 'vault');
  const path = join(folder, 'draft.json');
  return {
    read(): unknown {
      try {
        return JSON.parse(readFileSync(path, 'utf8'));
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
        throw new Error('本机知识库草稿无法读取，已保留原文件。');
      }
    },
    write(draft: unknown) {
      const next = join(folder, randomUUID() + '.tmp');
      try {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        writeFileSync(next, JSON.stringify(draft), { mode: 0o600, flag: 'wx', flush: true });
        renameSync(next, path);
      } catch {
        throw new Error('无法保存本机知识库草稿，请检查权限和可用空间。');
      }
    },
  };
}
