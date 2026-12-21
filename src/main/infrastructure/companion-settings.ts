import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { defaultCompanionSchema, preferencesSchema } from '../application/companion-input.ts';
import { type Companion, type CompanionPreferences } from '../domain/companions.ts';
import { customCompanionId } from './companion-files.ts';
import type { createCompanionRegistry } from './companion-registry.ts';

type Directory = Pick<ReturnType<typeof createCompanionRegistry>, 'list' | 'snapshot' | 'partnerNames'>;

export function createCompanionSettings(file: string, source: Companion[] | Directory) {
  const registry = Array.isArray(source)
    ? {
        list: () => ({
          warnings: [],
          profiles: source.map(({ id, name, description }) => ({ id, name, description })),
        }),
        snapshot: () => source.map((profile) => ({ ...profile })),
        partnerNames: () => source.map(({ name }) => name),
      }
    : source;
  const defaults: CompanionPreferences = {
    defaultId: registry.list().profiles[0].id,
    sources: { current: true, shelf: true, work: false, viewpoints: false, daily: false, inbox: false },
  };
  const available = (id: string) => registry.list().profiles.some((item) => item.id === id);
  function validate(value: unknown, fromDisk = false) {
    const parsed = preferencesSchema.safeParse(value);
    // A damaged custom profile leaves the default unselected. Other explicit choices can
    // still use the recorded source permissions, without silently choosing a replacement.
    if (
      !parsed.success ||
      (!available(parsed.data.defaultId) && !(fromDisk && customCompanionId.test(parsed.data.defaultId)))
    )
      throw new Error('请重新选择默认阅读伙伴。');
    return parsed.data;
  }
  async function read() {
    try {
      return validate(JSON.parse(await readFile(file, 'utf8')), true);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return structuredClone(defaults);
      throw new Error('无法读取伙伴设置，请重新选择并保存。', { cause: error });
    }
  }
  async function save(input: unknown) {
    const preferences = validate(input);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + randomUUID();
    try {
      await writeFile(temp, JSON.stringify(preferences), { mode: 0o600, flag: 'wx' });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
    return { ...registry.list(), preferences };
  }
  // The old flags still describe the scope of the separate reflection workflow.
  // Changing the default reader must never rewrite those flags.
  async function saveDefault(input: unknown) {
    const parsed = defaultCompanionSchema.safeParse(input);
    if (!parsed.success) throw new Error('请重新选择默认阅读伙伴。');
    const { preferences } = await status();
    return save({ ...preferences, defaultId: parsed.data.defaultId });
  }
  async function status() {
    try {
      const preferences = await read();
      const directory = registry.list();
      if (!available(preferences.defaultId)) {
        return {
          ...directory,
          preferences,
          warnings: [...directory.warnings, '默认伙伴不可用，请重新选择。仍可点名其他伙伴。'],
        };
      }
      return { ...directory, preferences };
    } catch (error) {
      const sources = { ...defaults.sources, current: false, shelf: false };
      return {
        ...registry.list(),
        preferences: { defaultId: defaults.defaultId, sources },
        error: error instanceof Error ? error.message : '无法读取伙伴设置，请重新选择并保存。',
      };
    }
  }
  return { read, save, saveDefault, status, registry };
}
