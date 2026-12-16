import { randomUUID } from 'node:crypto';
import type { Companion } from '../domain/companions.ts';
import { companionFiles, editableProfile, profileRevision, type StoredCompanion } from './companion-files.ts';

const updateProfile = editableProfile.extend(profileRevision.shape);
const invalid = '请检查伙伴姓名、简介和人格正文。姓名最多 16 字，简介最多 120 字，正文为 1 至 6000 字。';

function summary({ id, name, description, kind, version, invite }: StoredCompanion) {
  return { id, name, description, kind, version, invite };
}

function original(profile: Companion, order: number): StoredCompanion {
  const { id, name, description, version } = profile;
  return { id, name, description, kind: 'builtin', version, invite: true, order, aliases: [], soul: '' };
}

export function createCompanionRegistry(
  directory: string,
  builtins: readonly Companion[],
  prompt: (id: string) => string,
) {
  const originals = new Map(builtins.map((p, i) => [p.id, original(p, i)]));
  const active = new Map(originals);
  const saved = new Map<string, StoredCompanion>();
  const listeners = new Set<() => void>();
  const warnings: string[] = [];
  const files = companionFiles(directory, new Set(originals.keys()));

  // Even a renamed built-in must be able to return to its original name.
  function conflict(name: string, id: string) {
    return [...originals.values(), ...active.values()].some((item) => item.id !== id && item.name === name);
  }

  let order = originals.size;
  for (const entry of files.load(warnings)) {
    const base = originals.get(entry.id);
    const profile =
      base && entry.kind === 'builtin'
        ? { ...base, aliases: entry.aliases, version: Math.max(base.version, entry.version) }
        : entry;
    if (conflict(profile.name, entry.id)) {
      warnings.push('一份本机伙伴档案与现有姓名重复，已跳过该份配置。');
      continue;
    }
    order = Math.max(order, entry.order + 1);
    active.set(entry.id, profile);
    saved.set(entry.id, entry);
  }

  const profiles = () => Array.from(active.values(), summary);
  let indexWarning = '';
  function refreshIndex() {
    try {
      files.index(profiles());
      indexWarning = '';
    } catch {
      indexWarning = '本机伙伴名册索引暂时无法更新，原档案已保留。';
    }
  }
  refreshIndex();

  function lookup(id: unknown) {
    const profile = typeof id === 'string' && active.get(id);
    if (!profile) throw Error('该阅读伙伴不可用，请重新选择。');
    return profile;
  }

  function bundledBody(entry: StoredCompanion) {
    const text = prompt('companions.' + entry.id);
    const prefix = '你是' + entry.name + '。';
    return text.startsWith(prefix) ? text.slice(prefix.length) : text;
  }

  function get(id: unknown) {
    const entry = lookup(id);
    const soul = entry.kind === 'builtin' ? bundledBody(entry) : entry.soul;
    return { ...summary(entry), soul };
  }

  function current(id: string, version: number) {
    const entry = lookup(id);
    if (entry.version !== version) throw Error('伙伴已更新，请重新打开编辑器。');
    return entry;
  }

  // Synchronous, bounded file replacement keeps revision checks and publication
  // in one main-process turn, including simultaneous requests from two editors.
  function commit(entry: StoredCompanion) {
    const prior = active.get(entry.id);
    if (conflict(entry.name, entry.id)) throw Error('伙伴姓名已使用，请换一个名字。');
    if (prior && prior.name !== entry.name) entry.aliases = [...new Set([...prior.aliases, prior.name])];
    try {
      files.save(entry, saved.get(entry.id));
    } catch {
      throw Error('无法保存本机伙伴，请检查文件及权限或重新打开应用。');
    }
    active.set(entry.id, entry);
    saved.set(entry.id, entry);
    refreshIndex();
    const result = get(entry.id);
    for (const callback of listeners) {
      try {
        callback();
      } catch {
        console.warn('伙伴已保存，窗口未能收到更新通知。');
      }
    }
    return result;
  }

  return {
    list: () => ({
      profiles: profiles(),
      warnings: indexWarning ? [...warnings, indexWarning] : [...warnings],
    }),
    get,
    snapshot(): Companion[] {
      const snapshot = Array.from(active.values(), ({ id, name, description, version, soul, invite }) => {
        const base = originals.get(id);
        // An invitation or summary edit alone must not reformat an unchanged built-in prompt.
        const edited = soul && (!base || base.name !== name || bundledBody(base) !== soul);
        return Object.freeze({
          id,
          name,
          description,
          version,
          invite,
          promptId: 'companions.' + id,
          ...(edited && { soul }),
        });
      });
      Object.freeze(snapshot);
      return snapshot;
    },
    partnerNames: () => [...new Set([...active.values()].flatMap((p) => [p.name, ...p.aliases]))],
    onChanged(callback: () => void) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    async create(input: unknown) {
      const parsed = editableProfile.safeParse(input);
      if (!parsed.success) throw Error(invalid);
      const id = 'u_' + randomUUID().replaceAll('-', '');
      return commit({ ...parsed.data, id, kind: 'custom', order: order++, aliases: [], version: 1 });
    },
    async update(input: unknown) {
      const parsed = updateProfile.safeParse(input);
      if (!parsed.success) throw Error(invalid);
      const { id, version } = parsed.data;
      const prior = current(id, version);
      const kind = originals.has(id) ? 'override' : 'custom';
      return commit({ ...prior, ...parsed.data, kind, version: version + 1 });
    },
    async restoreDefault(input: unknown) {
      const parsed = profileRevision.safeParse(input);
      if (!parsed.success) throw Error('无效的阅读伙伴版本。');
      const { id, version } = parsed.data;
      const base = originals.get(id);
      const prior = current(id, version);
      if (!base || prior.kind !== 'override') throw Error('仅修改过的内置伙伴可以恢复默认人格。');
      return commit({ ...base, aliases: prior.aliases, version: Math.max(base.version, version) + 1 });
    },
  };
}
