import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { profileSchema } from '../application/companion-input.ts';

const controls = /[\p{Cc}\p{Cs}]/u;
export const editableProfile = z.strictObject({
  name: profileSchema.shape.name,
  description: profileSchema.shape.description.refine((s) => !controls.test(s)),
  invite: z.boolean(),
  soul: z
    .string()
    .max(6000)
    .transform((s) => s.replace(/\r\n/g, '\n'))
    .refine((s) => s.trim().length > 0 && !controls.test(s.replace(/[\t\n]/g, ''))),
});
export const profileRevision = z.strictObject({
  id: profileSchema.shape.id,
  version: z.int().positive(),
});
const stored = z.object({
  ...profileRevision.shape,
  ...editableProfile.omit({ soul: true }).shape,
  kind: z.enum(['builtin', 'custom', 'override']),
  order: z.int().nonnegative(),
  aliases: z.array(profileSchema.shape.name),
});
export type StoredCompanion = z.infer<typeof stored> & { soul: string };

// The file is authoritative. A single atomic rename commits both the profile
// and its Markdown. The roster index never participates in prompt assembly.
function encode(entry: StoredCompanion) {
  const { soul, ...profile } = entry;
  const header = stored.parse(profile);
  const sha256 = createHash('sha256')
    .update(JSON.stringify(header) + '\n' + soul)
    .digest('hex');
  return '---\n' + JSON.stringify({ ...header, sha256 }) + '\n---\n' + soul;
}

function decode(raw: string): StoredCompanion {
  const split = raw.indexOf('\n---\n', 4);
  if (!raw.startsWith('---\n') || split < 0) throw Error('人格文件缺少档案。');
  const header = stored.parse(JSON.parse(raw.slice(4, split)));
  const soul = raw.slice(split + 5);
  if (header.kind === 'builtin' ? soul !== '' : !editableProfile.shape.soul.safeParse(soul).success)
    throw Error('人格正文无效。');
  // Re-encode the parsed fields to verify both the digest and the exact set of header keys.
  const entry = { ...header, soul };
  if (encode(entry) !== raw) throw Error('人格版本校验失败。');
  return entry;
}

function directory(path: string, create = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw Error('伙伴目录无效。');
  if (!stat && create) mkdirSync(path, { mode: 0o700 });
  return Boolean(stat || create);
}

function read(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw Error('伙伴文件无效。');
  return readFileSync(path, 'utf8');
}

function replace(path: string, value: string) {
  const temp = path + '.' + randomUUID();
  try {
    writeFileSync(temp, value, { mode: 0o600, flag: 'wx', flush: true });
    renameSync(temp, path);
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
  }
}

export const customCompanionId = /^u_[a-f0-9]{32}$/;
export function companionFiles(root: string, builtinIds: ReadonlySet<string>) {
  function owns(id: string, custom: boolean) {
    return custom ? customCompanionId.test(id) && !builtinIds.has(id) : builtinIds.has(id);
  }

  function load(warnings: string[]) {
    const entries: StoredCompanion[] = [];
    for (const folder of ['custom', 'overrides']) {
      const base = join(root, folder);
      try {
        if (!directory(root) || !directory(base)) continue;
        for (const id of readdirSync(base)) {
          if (!owns(id, folder === 'custom')) continue;
          try {
            const dir = join(base, id);
            directory(dir);
            const raw = read(join(dir, 'SOUL.md'));
            if (!raw) throw Error('缺少人格文件。');
            const entry = decode(raw);
            if (entry.id !== id || !owns(id, entry.kind === 'custom')) throw Error('伙伴标识不匹配。');
            entries.push(entry);
          } catch {
            warnings.push('一份本机伙伴档案无法校验，已跳过该份配置。');
          }
        }
      } catch {
        warnings.push('无法读取本机伙伴目录，请检查文件及权限。');
      }
    }
    return entries.sort((a, b) => a.order - b.order);
  }

  function save(entry: StoredCompanion, previous: StoredCompanion | undefined) {
    const custom = entry.kind === 'custom';
    if (!owns(entry.id, custom)) throw Error('无效的伙伴标识。');
    const base = join(root, custom ? 'custom' : 'overrides');
    const dir = join(base, entry.id);
    for (const path of [root, base, dir]) directory(path, true);
    const path = join(dir, 'SOUL.md');
    if (read(path) !== (previous ? encode(previous) : undefined)) throw Error('伙伴已变化。');
    replace(path, encode(entry));
  }

  function index(profiles: unknown) {
    const path = join(root, 'profiles.json');
    if (!directory(root)) return;
    const value = JSON.stringify(profiles, null, 2) + '\n';
    if (read(path) !== value) replace(path, value);
  }
  return { load, save, index };
}
