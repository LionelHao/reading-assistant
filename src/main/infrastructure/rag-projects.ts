import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import ReadingRAG from '../../shared/reading-rag.cjs';
import type { Source } from '../domain/reading.ts';

const script = fileURLToPath(new URL('../dev-brain-search.py', import.meta.url));
const id = z
  .string()
  .min(1)
  .max(255)
  .regex(/^(?!\.)[^/\\\p{Cc}]+$/u)
  .refine((s) => s.trim() !== '');
const ids = z
  .array(id)
  .max(256)
  .refine((items) => new Set(items).size === items.length);
const mode = z.enum(['keyword', 'semantic', 'hybrid', 'deep']);
const inspection = z.strictObject({ projects: ids });
const request = inspection.extend({ query: z.string().trim().min(1).max(500), mode });
const snapshot = inspection.extend({
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  updatedAt: z.iso.datetime({ offset: true }),
});
const result = snapshot.extend({
  hits: z
    .array(
      z.strictObject({
        kind: z.literal('project'),
        title: z.string().min(1).max(4096),
        path: z.string().min(1).max(4096),
        locator: z.string().regex(/^(?:L\d+-L\d+|\/[^\p{Cc}]+)$/u),
        url: z.string().min(1),
        text: z
          .string()
          .min(1)
          .refine((s) => Array.from(s).length <= 1000),
      }),
    )
    .max(4),
  degraded: z.array(z.literal('model_unavailable')).max(1),
});
const stale = z.strictObject({ error: z.literal('index_stale') });

function validHits({ revision, hits, projects }: z.infer<typeof result>) {
  const prefix = 'https://github.com/LionelHao/dev-brain/blob/' + revision + '/';
  return hits.every(({ path, locator, url }) => {
    const parts = path.split('/');
    if (!ReadingRAG.projectFile(path) || !projects.includes(parts[1])) return false;
    if (parts.some((part) => !id.safeParse(part).success)) return false;
    // Match the canonical Git URL produced by Python's urllib.parse.quote(path).
    const encoded = parts.map((part) =>
      encodeURIComponent(part).replace(/[!'()*]/gu, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()),
    );
    return url === prefix + encoded.join('/') + (locator.startsWith('L') ? '#' + locator : '');
  });
}

/** Queries stay in a private stdin pipe. The read worker has no model key, GitHub or tracing environment. */
export function createRagProjects(database: string, root: string) {
  const python = join(root, '.venv', 'bin', 'python');
  const mirror = process.env.DEVBRAIN_MIRROR_PATH;
  const env = {
    HOME: process.env.HOME,
    PATH: '/usr/bin:/bin',
    PYTHONPATH: root,
    ...(mirror && { DEVBRAIN_MIRROR_PATH: mirror }),
  };
  async function run(input: z.infer<typeof inspection> | z.infer<typeof request>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (process.env.DEVBRAIN_RAG_ENABLED === '0') throw new Error('unavailable');
    let value: unknown;
    try {
      const output = await new Promise<string>((resolve, reject) => {
        const child = execFile(
          python,
          ['-sB', '-X', 'utf8', script, 'mobile-search', database],
          { cwd: root, env, signal, timeout: 10_000, maxBuffer: 512 * 1024, encoding: 'utf8' },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
        child.stdin?.on('error', reject);
        child.stdin?.end(JSON.stringify(input));
      });
      value = JSON.parse(output);
    } catch {
      signal.throwIfAborted();
      throw new Error('unavailable');
    }
    signal.throwIfAborted();
    if (stale.safeParse(value).success) throw new Error('index_stale');
    return value;
  }
  async function inspect(projects: string[], signal: AbortSignal) {
    const input = inspection.safeParse({ projects });
    if (!input.success) throw new Error('unavailable');
    const response = snapshot.safeParse(await run(input.data, signal));
    if (!response.success || !response.data.projects.every((p) => input.data.projects.includes(p)))
      throw new Error('unavailable');
    return response.data;
  }
  async function search(
    projects: string[],
    query: string,
    strategy: z.infer<typeof mode>,
    signal: AbortSignal,
  ): Promise<z.infer<typeof snapshot> & { hits: Source[]; degraded: string[] }> {
    const input = request.safeParse({ projects, query, mode: strategy });
    if (!input.success || !projects.length) throw new Error('unavailable');
    const response = result.safeParse(await run(input.data, signal));
    if (
      !response.success ||
      response.data.projects.length !== input.data.projects.length ||
      response.data.projects.some((p, i) => p !== input.data.projects[i]) ||
      !validHits(response.data)
    )
      throw new Error('unavailable');
    return response.data;
  }
  return { inspect, search };
}
