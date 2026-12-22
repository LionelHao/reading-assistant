import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { highlightData, type HighlightData } from '../application/highlight-input.ts';

// All callers including paired devices share one host queue. A failed write
// never becomes the base for a subsequent edit.
export function personalHighlights(directory: string) {
  const file = join(directory, 'highlights.json');
  let ready: Promise<unknown> = Promise.resolve();
  async function load(): Promise<HighlightData> {
    try {
      return highlightData.parse(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
        throw Error('个人划线暂时无法读取，已保留原记录。');
      return {
        version: 1,
        marks: [],
        drafts: [],
        sent: {},
        colors: [
          { id: 'red', name: '红色', hex: '#F29787' },
          { id: 'yellow', name: '黄色', hex: '#F5C852' },
          { id: 'green', name: '绿色', hex: '#76BF9E' },
        ],
      };
    }
  }
  function transaction<T>(operation: (data: HighlightData) => Promise<T>, write = true) {
    const job = ready.then(async () => {
      const state = await load();
      const value = await operation(state);
      if (write) {
        state.marks = state.marks.filter(
          (m) => !m.retired || state.drafts.some((d) => d.refs.some((r) => r.markId === m.id)),
        );
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const tmp = join(directory, randomUUID() + '.tmp');
        await writeFile(tmp, JSON.stringify(highlightData.parse(state)), { mode: 0o600, flag: 'wx' });
        await rename(tmp, file);
      }
      return value;
    });
    ready = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }
  return { transaction };
}
