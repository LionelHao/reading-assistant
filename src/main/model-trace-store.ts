import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ModelExchange, ObserveModelExchange } from './types.ts';

const tracePattern = /^[a-f0-9]{32}$/u;
const spanPattern = /^[a-f0-9]{16}$/u;

async function writeLocalFile(path: string, value: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, value, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** 完整请求和输出单独保存在本机，不进入可导入的追踪 JSONL。 */
export function createModelTraceStore(directory: string) {
  const preference = join(directory, 'capture-model-content');
  const contentFile = (id: string) => join(directory, 'model-content', id + '.json');
  let enabled = false;
  let revision = 0;
  let settings = readFile(preference, 'utf8').then(value => { enabled = value === 'true'; }).catch(error => {
    if (error.code !== 'ENOENT') console.warn('无法读取完整模型内容设置，记录保持关闭。');
  });

  return {
    async isEnabled() {
      await settings;
      return enabled;
    },
    async setEnabled(value: boolean) {
      if (typeof value !== 'boolean') throw new Error('无效的完整模型内容设置。');
      const saved = settings.then(async () => {
        await writeLocalFile(preference, String(value));
        if (enabled !== value) revision++;
        enabled = value;
        return enabled;
      });
      settings = saved.then(() => {}, () => {});
      return saved;
    },
    async observe(onExchange: ObserveModelExchange): Promise<ObserveModelExchange | undefined> {
      await settings;
      if (!enabled) return;
      const current = revision;
      return exchange => {
        if (enabled && revision === current) onExchange(exchange);
      };
    },
    write(traceId: string, calls: Record<string, ModelExchange>) {
      return writeLocalFile(contentFile(traceId), JSON.stringify(calls));
    },
    async read(traceId: string, spanId: string): Promise<ModelExchange | null> {
      if (typeof traceId !== 'string' || !tracePattern.test(traceId) ||
          typeof spanId !== 'string' || !spanPattern.test(spanId)) {
        throw new Error('无效的问答或模型调用编号。');
      }
      const content = await readFile(contentFile(traceId), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      return content === null ? null : JSON.parse(content)[spanId] ?? null;
    },
    remove(traceId: string) {
      return rm(contentFile(traceId), { force: true });
    },
    async removeExpired(metadata: string) {
      for (const line of metadata.split('\n')) {
        if (!line.trim()) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        const id = record?.traceId;
        if (typeof id === 'string' && tracePattern.test(id) && Array.isArray(record.spans) &&
            record.spans.some((span: { hasContent?: boolean } | null) => span?.hasContent === true)) {
          await rm(contentFile(id), { force: true });
        }
      }
    },
  };
}
