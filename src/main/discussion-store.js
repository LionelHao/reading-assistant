import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// 间接依赖只记来源分类与文档标识，不重复保存旧问题或旧摘录。
function sourceDependencies(inputs) {
  const unique = new Map();
  for (const input of inputs) {
    if (['work', 'daily', 'viewpoints', 'inbox'].includes(input)) unique.set(input, input);
    else if (typeof input?.memory === 'string' && input.memory) {
      unique.set('memory:' + input.memory, { memory: input.memory });
    } else if (typeof input?.document === 'string' && input.document) {
      unique.set('doc:' + input.document, { document: input.document });
    } else throw new Error('无法识别讨论的来源权限。');
  }
  return [...unique.values()];
}

/** 持久化每段讨论，按会话串行写入，文件替换后再返回新状态。 */
export function createDiscussionStore(root, { removeQuality } = {}) {
  const writes = new Map();
  /** 拒绝把任意路径作为会话标识。 */
  function path(id) {
    if (typeof id !== 'string' || !uuid.test(id)) throw new Error('无效的讨论标识。');
    return join(root, id + '.json');
  }

  // 资料快照和发言在同一文件内原子更新。所有窗口、同步、发布和标注入口只读公开会话。
  async function load(id) {
    const { localHistory = {}, ...session } = JSON.parse(await readFile(path(id), 'utf8'));
    return { session, localHistory };
  }

  async function read(id) {
    return (await load(id)).session;
  }

  async function memory(id) {
    return (await load(id)).localHistory;
  }

  /** 在切换文件名之前写入完整内容。 */
  async function write(session, localHistory) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temp = join(root, '.write-' + randomUUID());
    try {
      const data = localHistory && Object.keys(localHistory).length ? { ...session, localHistory } : session;
      await writeFile(temp, JSON.stringify(data), { mode: 0o600 });
      await rename(temp, path(session.id));
    } finally {
      await rm(temp, { force: true });
    }
  }

  /** 创建绑定到固定资料版本与选区的讨论。 */
  async function create(document, anchor, highlight) {
    const now = new Date().toISOString();
    const session = { id: randomUUID(), document, anchor, ...(highlight && {highlight}), createdAt: now, updatedAt: now, turns: [] };
    await write(session);
    return session;
  }

  async function all() {
    let entries;
    try {
      entries = await readdir(root);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const sessions = await Promise.all(entries
      .filter(name => name.endsWith('.json') && uuid.test(name.slice(0, -5)))
      .map(name => read(name.slice(0, -5)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      })));
    return sessions.filter(Boolean);
  }

  /** 返回某篇资料的讨论列表，选择原文后可继续已有讨论。 */
  async function list(document) {
    return (await all()).filter(session => !session.highlight && session.document === document)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(({ id, anchor, updatedAt, turns }) => ({ id, anchor, updatedAt, turns: turns.length }));
  }

  function serialize(id, operation) {
    const result = (writes.get(id) || Promise.resolve()).then(operation);
    const tail = result.catch(() => {});
    writes.set(id, tail);
    void tail.then(() => {
      if (writes.get(id) === tail) writes.delete(id);
    });
    return result;
  }

  /** 在一个会话事务中变更消息，避免并发覆盖和半写入。 */
  function update(id, mutate, snapshot) {
    return serialize(id, async () => {
      const { session, localHistory } = await load(id);
      let next = localHistory;
      mutate(session);
      if (snapshot) {
        const { turnId, sources, dependencies = [] } = snapshot;
        const turn = session.turns.find(record => record.id === turnId);
        if (!turn || typeof turnId !== 'string' || !turnId || turnId === 'dependencies' ||
            !Array.isArray(sources) || !Array.isArray(dependencies)) {
          throw new Error('无法绑定本场讨论的资料。');
        }
        // 旧版一次性回看不进入记忆。新查到的跨场原话只留在本机快照。
        const local = sources.filter(source => source.kind === 'library' || source.kind === 'project');
        if (turn.action !== 'recall' && local.length) next = { ...localHistory, [turnId]: local };
        if (turn.action !== 'recall' && dependencies.length) {
          next.dependencies = { ...next.dependencies, [turnId]: sourceDependencies(dependencies) };
        }
      }
      session.updatedAt = new Date().toISOString();
      await write(session, next);
      return session;
    });
  }

  // 标注与讨论共用会话锁。读取和写入独立标注时不改动讨论内容、排序或同步时间。
  function withSession(id, run) {
    return serialize(id, async () => {
      if (await wasRemoved(id)) throw new Error('这场讨论已删除。');
      return run(await read(id));
    });
  }

  function remove(id, beforeRemove) {
    return serialize(id, async () => {
      const file = path(id);
      if (beforeRemove) {
        const session = await read(id).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!session) return;
        beforeRemove(session);
      }
      await mkdir(join(root, '.removed'), { recursive: true });
      await writeFile(join(root, '.removed', id), '', { mode: 0o600 });
      await removeQuality?.(id);
      await rm(file, { force: true });
    });
  }

  function mergeCloudTurn(document, id, anchor, turn) {
    return serialize(id, async () => {
      let session, localHistory;
      try { ({ session, localHistory } = await load(id)); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        session = { id, document, anchor, createdAt: turn.createdAt, turns: [] };
      }
      if (session.document !== document || session.anchor.page !== anchor.page || session.anchor.text !== anchor.text) {
        throw new Error('同步讨论的原文位置与本地记录冲突。');
      }
      const existing = session.turns.find(record => record.id === turn.id);
      if (existing) {
        if (existing.question !== turn.question || existing.reply !== turn.reply) throw new Error('同步讨论内容与本地记录冲突。');
        return false;
      }
      // A late cloud turn can sort into the range already shown for approval.
      const through = session.proposal?.state === 'offered' && session.proposal.through;
      const ending = through ? session.turns.findIndex(item => item.id === through) : -1;
      const reviewed = session.turns.slice(0, ending + 1);
      session.turns.push(turn);
      session.turns.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      if (through && (ending < 0 || reviewed.some((item, index) => item !== session.turns[index]))) {
        delete session.proposal;
      }
      session.updatedAt = session.turns.at(-1).createdAt;
      await write(session, localHistory);
      return true;
    });
  }

  async function wasRemoved(id) {
    path(id);
    try { await access(join(root, '.removed', id)); return true; }
    catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }
  return { create, list, all, read, memory, update, withSession, remove, mergeCloudTurn, wasRemoved };
}
