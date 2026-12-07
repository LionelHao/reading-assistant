import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const script = fileURLToPath(new URL('./dev-brain-search.py', import.meta.url));

/** 连接现有的只读 dev-brain 检索，应用使用独立索引。 */
export function createProjectSearch(database) {
  const configured = process.env.DEVBRAIN_RAG_PATH?.trim();
  const root = configured || join(homedir(), 'vaults', 'dev-brain-rag');
  const python = join(root, '.venv', 'bin', 'python');
  const available = process.env.DEVBRAIN_RAG_ENABLED !== '0' && existsSync(python);
  let refreshTask;
  let followUp;
  let state = available ? 'checking' : 'unavailable';

  /** 用显式参数调用已有实现，查询或资料内容不会作为 shell 命令执行。 */
  async function execute(operation, args, options) {
    const { stdout } = await run(python, ['-B', script, operation, database, ...args], {
      cwd: root,
      env: {
        ...process.env,
        PYTHONPATH: root,
        PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`,
      },
      maxBuffer: 256 * 1024,
      ...options,
    });
    return JSON.parse(stdout);
  }

  /** 合并重复刷新。刷新失败时现有候选索引由 dev-brain 服务保留。 */
  function refresh(afterCurrent = false) {
    if (!available) return Promise.resolve(undefined);
    if (refreshTask) {
      if (!afterCurrent) return refreshTask;
      followUp ??= refreshTask.then(() => {
        followUp = undefined;
        return refresh();
      });
      return followUp;
    }
    state = 'checking';
    refreshTask = execute('refresh', [], { timeout: 480_000 })
      .then(result => { state = 'ready'; return result; })
      .catch(() => { state = 'unavailable'; return undefined; })
      .finally(() => { refreshTask = undefined; });
    return refreshTask;
  }

  /** 查询项目或全库，证据以实际 GitHub 提交与行位置返回。 */
  async function search(query, project, overview, signal, hint = '') {
    if (!available) return { hits: [], note: '项目知识库尚未连接。' };
    const scope = typeof project === 'string' && /^[\w-]{1,70}$/.test(project) ? project : '';
    if (!existsSync(database)) {
      void refresh();
      return { hits: [], note: '项目知识库正在检查版本或重建索引，稍后可重新查找。' };
    }
    try {
      return { hits: await execute('search', [query.slice(0, 500), scope, String(overview === true), hint.slice(0, 500)],
        { timeout: 20_000, signal }) };
    } catch {
      signal?.throwIfAborted();
      void refresh();
      return { hits: [], note: '暂时无法核对 GitHub 的最新项目资料，正在刷新索引。' };
    }
  }

  return { refresh, search, status: () => state };
}
