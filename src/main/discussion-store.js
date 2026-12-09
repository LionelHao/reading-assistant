import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** 持久化每段讨论，按会话串行写入，文件替换后再返回新状态。 */
export function createDiscussionStore(root) {
  const writes = new Map();
  /** 拒绝把任意路径作为会话标识。 */
  function path(id) {
    if (typeof id !== 'string' || !uuid.test(id)) throw new Error('无效的讨论标识。');
    return join(root, id + '.json');
  }

  /** 读取保存的会话数据。 */
  async function read(id) {
    return JSON.parse(await readFile(path(id), 'utf8'));
  }

  /** 在切换文件名之前写入完整内容。 */
  async function write(session) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temp = join(root, '.write-' + randomUUID());
    try {
      await writeFile(temp, JSON.stringify(session), { mode: 0o600 });
      await rename(temp, path(session.id));
    } finally {
      await rm(temp, { force: true });
    }
  }

  /** 创建绑定到固定资料版本与选区的讨论。 */
  async function create(document, anchor) {
    const now = new Date().toISOString();
    const session = { id: randomUUID(), document, anchor, createdAt: now, updatedAt: now, turns: [] };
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
    return (await all()).filter(session => session.document === document)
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
  function update(id, mutate) {
    return serialize(id, async () => {
      const session = await read(id);
      mutate(session);
      session.updatedAt = new Date().toISOString();
      await write(session);
      return session;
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
      await rm(file, { force: true });
    });
  }

  function mergeCloudTurn(document, id, anchor, turn) {
    return serialize(id, async () => {
      let session;
      try { session = await read(id); }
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
      session.turns.push(turn);
      session.turns.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      session.updatedAt = session.turns.at(-1).createdAt;
      await write(session);
      return true;
    });
  }

  async function wasRemoved(id) {
    path(id);
    try { await access(join(root, '.removed', id)); return true; }
    catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }
  return { create, list, all, read, update, remove, mergeCloudTurn, wasRemoved };
}
