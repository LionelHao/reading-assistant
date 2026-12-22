import { childEnvironment } from './infrastructure/child-environment.ts';
import { preferencesSchema } from './application/companion-input.ts';
import { browseRequest } from './application/note-browser.ts';
import { hasNotes } from './domain/companion-context.ts';
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';

const run = promisify(execFile);
const script = fileURLToPath(new URL('./dev-brain-search.py', import.meta.url));

function readingIndexReady(status) {
  return status?.current === true && !status.error &&
    status.indexedPreferences?.daily === true && status.indexedPreferences?.inbox === true;
}

// Python slices excerpts by Unicode characters, not JavaScript UTF-16 units.
const excerpt = (limit) => z.string().min(1).refine((text) => Array.from(text).length <= limit);
const snapshotHit = z.strictObject({
  kind: z.literal('project'),
  title: z.string(),
  path: z.string().min(1),
  locator: z.string().min(1),
  url: z.string().url(),
  text: excerpt(1000),
});
const snapshotResult = z.strictObject({
  note: z.string().min(1).optional(),
  hits: z.array(snapshotHit).max(4),
});
const inventoryResult = snapshotResult.extend({
  projectCount: z.number().int().nonnegative(),
  projectIds: z.array(z.string().regex(/^[^/\\\p{Cc}]+$/u)).optional(),
  hits: z.array(snapshotHit.extend({
    path: z.string().regex(/^10-Projects\/[^/]+\/(?!观点\/|讨论\/).+/u),
    text: excerpt(850),
  })).max(24),
}).refine(({ hits, projectCount, projectIds }) => {
  const preview = hits.map((hit) => hit.path.split('/')[1]);
  const ids = projectIds ?? preview;
  return hits.length === Math.min(projectCount, 24) && ids.length === projectCount &&
    new Set(ids).size === ids.length && preview.every((name, i) => ids[i] === name);
});

/** 连接现有的只读 dev-brain 检索，应用使用独立索引。 */
export function createProjectSearch(database, { queryEmbedding = true } = {}) {
  const configured = process.env.DEVBRAIN_RAG_PATH?.trim();
  const root = configured || join(homedir(), 'vaults', 'dev-brain-rag');
  const python = join(root, '.venv', 'bin', 'python');
  const available = () => process.env.DEVBRAIN_RAG_ENABLED !== '0' && existsSync(python);
  const shutdown = new AbortController();
  const connected = () => !shutdown.signal.aborted && available() && existsSync(database);
  const preferencesFile = join(dirname(database), 'dev-brain-preferences.json');
  const emptyPreferences = { daily: false, inbox: false };
  const paths = [...(process.env.PATH || '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean);
  const runtime = {
    cwd: root,
    env: {
      ...childEnvironment(),
      PYTHONPATH: root,
      PATH: [...new Set(paths)].join(delimiter),
    },
  };
  let refreshTask;
  let followUp;
  let state = available() ? 'checking' : 'unavailable';
  let refreshError = '';
  let timer;


  /** 用显式参数调用已有实现，查询或资料内容不会作为 shell 命令执行。 */
  async function execute(operation, args, options) {
    const { stdout } = await run(python, ['-B', script, operation, database, ...args], {
      ...runtime,
      maxBuffer: 256 * 1024,
      ...options,
      signal: options.signal ? AbortSignal.any([shutdown.signal, options.signal]) : shutdown.signal,
    });
    return JSON.parse(stdout);
  }

  /** 合并重复刷新。刷新失败时现有候选索引由 dev-brain 服务保留。 */
  function refresh(afterCurrent = false, operation = 'refresh') {
    if (shutdown.signal.aborted || !available()) return Promise.resolve(undefined);
    if (refreshTask) {
      if (!afterCurrent) return refreshTask;
      followUp ??= refreshTask.then(() => {
        followUp = undefined;
        return refresh();
      });
      return followUp;
    }
    state = 'checking';
    refreshTask = execute(operation, [], { timeout: 900_000 })
      .then(result => {
        state = readingIndexReady(result) ? 'ready' : 'unavailable';
        refreshError = '';
        return result;
      })
      .catch(() => {
        state = 'unavailable';
        refreshError = '知识库更新未完成，请检查镜像、GitHub 连接与本机检索环境。';
        return undefined;
      })
      .finally(() => { refreshTask = undefined; });
    return refreshTask;
  }

  function start() {
    if (timer || shutdown.signal.aborted || !available()) return;
    void refresh();
    const interval = Number(process.env.DEVBRAIN_REFRESH_INTERVAL_MS);
    timer = setInterval(() => void refresh(false, 'poll'), Number.isSafeInteger(interval) && interval >= 250 ? interval : 60_000);
    timer.unref();
  }

  function validatePreferences(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        typeof input.daily !== 'boolean' || typeof input.inbox !== 'boolean' ||
        Object.keys(input).length !== 2)
      throw new Error('知识库目录设置无效。');
    return { daily: input.daily, inbox: input.inbox };
  }

  // 写作与专门回顾仍使用旧授权。阅读索引升级不能改写它。
  async function readPreferences() {
    try {
      return validatePreferences(JSON.parse(await readFile(preferencesFile, 'utf8')));
    } catch (error) {
      if (error.code === 'ENOENT') return { ...emptyPreferences };
      throw new Error('无法读取原有知识库范围。');
    }
  }

  async function vaultStatus() {
    if (!available())
      return { current: false, error: '本机知识库检索环境未连接。' };
    try {
      const details = await execute('status', [], { timeout: 10_000 });
      const error = details.error || refreshError || null;
      return { ...details, current: !error && readingIndexReady(details), error };
    } catch {
      return { current: false, error: '无法读取知识库索引状态。' };
    }
  }

  async function writingVaultStatus() {
    try {
      const preferences = await readPreferences();
      return { ...(await vaultStatus()), preferences };
    } catch (error) {
      return { current: false, error: error.message };
    }
  }

  // 写作只查询本地，并在执行前重新核对原有范围。
  async function writingSearch(query, project, overview, signal, hint, sources) {
    signal?.throwIfAborted();
    const scope = preferencesSchema.shape.sources.parse(sources);
    if (scope.daily || scope.inbox) {
      const enabled = await readPreferences();
      scope.daily &&= enabled.daily;
      scope.inbox &&= enabled.inbox;
    }
    return search(query, project, overview, signal, hint, scope, false, { allowStale: true });
  }

  /** 发现时只返回本机定位信息，二次核验仅允许指定的原件。 */
  async function recall(query, session, explicit, approvedPaths, signal, options) {
    if (!available() || !existsSync(database)) throw new Error('个人知识库索引尚未就绪。');
    try {
      const paths = approvedPaths ?? [];
      const args = [query, session, String(explicit), JSON.stringify(paths)];
      if (options !== undefined)
        args.push(JSON.stringify(queryEmbedding === true ? options : { ...options, queryEmbedding: false }));
      const rows = await execute('recall', args, {
        timeout: paths.length ? 20_000 : 2_500, signal,
      });
      return paths.length ? rows.filter(row => paths.includes(row.path)) : rows;
    } catch {
      signal?.throwIfAborted();
      // Child process exceptions can include the query. Never forward the raw diagnostic.
      throw new Error('暂时无法核对个人知识库的讨论记录。');
    }
  }

  /** 发布前只比较当前本机索引中的路径与对象版本，不读取原话。 */
  async function verifyReview(sources) {
    if (!available() || !existsSync(database) || !Array.isArray(sources) || !sources.length || sources.length > 9)
      return false;
    try {
      const keys = sources.map(({ path, oid }) => ({ path, oid }));
      return (await execute('verify-review', [JSON.stringify(keys)], { timeout: 2_500 })) === true;
    } catch {
      return false;
    }
  }

  /** 查询项目或全库，证据以实际 GitHub 提交与行位置返回。 */
  async function search(query, project, overview, signal, hint = '', sources, inventory = false, options) {
    signal?.throwIfAborted();
    if (!available()) return { hits: [], note: '个人知识库尚未连接。' };
    const local = options?.allowStale === true;
    const permitted = sources === undefined ? undefined : preferencesSchema.shape.sources.parse(sources);
    if ((local && (!permitted || !hasNotes(permitted))) || (inventory && permitted && !permitted.work))
      return { hits: [], note: '本轮尚未获得查阅权限。' };
    if (!existsSync(database)) {
      if (local) return { hits: [], note: '知识库还没有可用的完整本地副本。' };
      void refresh();
      return { hits: [], note: '个人知识库正在更新索引，稍后可重新查找。' };
    }
    const topic = query.slice(0, 500);
    try {
      if (local) {
        const args = [
          topic, project ?? '', String(overview === true), JSON.stringify(permitted),
          String(inventory === true), String(queryEmbedding === true),
        ];
        const result = await execute('snapshot-search', args, { timeout: 20_000, signal });
        signal?.throwIfAborted();
        if (!connected()) return { hits: [], note: '个人知识库已断开。' };
        return (inventory ? inventoryResult : snapshotResult).parse(result);
      }
      const scope = typeof project === 'string' && /^[\w-]{1,70}$/.test(project) ? project : '';
      if (inventory === true && !scope)
        return inventoryResult.parse(await execute('project-inventory', [topic], { timeout: 20_000, signal }));
      const args = [topic, scope, String(overview === true), hint.slice(0, 500)];
      if (permitted) args.push(JSON.stringify(permitted));
      return { hits: await execute('search', args, { timeout: 20_000, signal }) };
    } catch {
      signal?.throwIfAborted();
      if (local) return { hits: [], note: '这次无法读取仍获授权的完整本地副本，未能核对最新资料。' };
      void refresh();
      return { hits: [], note: '本轮未取得最新的知识库证据，正在检查索引。' };
    }
  }

  // 目录只从已发布的本机索引读取。调用方按操作校验返回值，再分配临时引用。
  async function browseNotes(request, sources, signal) {
    signal.throwIfAborted();
    const scope = preferencesSchema.shape.sources.parse(sources);
    const input = browseRequest.parse(request);
    if (!connected() || !hasNotes(scope) || scope.current || scope.shelf)
      throw new Error('本次无法浏览个人知识库。');
    try {
      const result = await execute('snapshot-browse', [JSON.stringify(scope), JSON.stringify(input)], {
        timeout: 20_000, signal,
      });
      signal.throwIfAborted();
      if (!connected()) throw new Error('个人知识库已断开。');
      return result;
    } catch {
      signal.throwIfAborted();
      throw new Error('本次无法核实知识库目录或文档版本。');
    }
  }

  /** 检查 Python 和检索模块，不查询资料或等待全库索引。 */
  async function checkDependency() {
    if (process.env.DEVBRAIN_RAG_ENABLED === '0') return { state: 'disabled', index: state };
    if (!available()) return { state: 'missing', index: state, path: root };
    try {
      await run(python, ['-B', '-c', 'from brainrag import index'], { ...runtime, timeout: 5000, signal: shutdown.signal });
    } catch {
      return { state: 'unavailable', index: state, path: root };
    }
    if (state === 'unavailable') void refresh();
    return { state: 'ready', index: state };
  }

  async function publishedIndex() {
    const info = await stat(database, { bigint: true });
    return [info.dev, info.ino, info.mtimeNs, info.size].join('/');
  }

  async function snapshotVersion() {
    if (!connected()) return null;
    try {
      // A removed note or a failed refresh can leave the SQLite file unchanged.
      // The status command checks only the local mirror, prefs and publication.
      const key = await publishedIndex();
      const state = await execute('status', [], { timeout: 10_000 });
      if (connected() && state.current === true && /^[0-9a-f]{40}$/.test(state.indexedSha) &&
          state.indexedSha === state.mirrorSha && key === await publishedIndex())
        return state.indexedSha + '/' + key;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error('项目知识库快照暂时无法核实。');
    }
    throw new Error('项目知识库范围或版本已变化，正在等待索引更新。');
  }

  async function exportSnapshot(key) {
    key ??= await snapshotVersion();
    if (!key || !connected()) throw new Error('项目知识库快照尚未就绪。');
    try {
      const snapshot = await execute('export-projects', [], { timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
      if (Array.isArray(snapshot.rows) && key.startsWith(snapshot.revision + '/') && key === await snapshotVersion())
        return snapshot;
    } catch {
      throw new Error('项目知识库快照暂时无法导出。');
    }
    throw new Error('项目知识库快照已更新，稍后重试。');
  }
  return {
    start, refresh, search, browseNotes, connected, recall, verifyReview, snapshotVersion, exportSnapshot, vaultStatus, readPreferences, status: () => state,
    forWriting: { search: writingSearch, vaultStatus: writingVaultStatus },
    checkDependency, close() { clearInterval(timer); shutdown.abort(); },
  };
}
