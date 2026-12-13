import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { preferencesSchema } from '../application/companion-input.ts';
import { type Companion, type CompanionPreferences } from '../domain/companions.ts';

export function createCompanionSettings(file: string, roster: Companion[]) {
  const profiles = roster.map(({ id, name, description }) => ({ id, name, description }));
  const defaults: CompanionPreferences = {
    defaultId: profiles[0].id,
    sources: { current: true, shelf: true, work: false, viewpoints: false, daily: false, inbox: false },
  };
  function validate(value: unknown) {
    const parsed = preferencesSchema.safeParse(value);
    if (!parsed.success || !profiles.some((item) => item.id === parsed.data.defaultId))
      throw new Error('请重新选择默认阅读伙伴和可主动查阅的资料。');
    return parsed.data;
  }
  async function read() {
    try {
      return validate(JSON.parse(await readFile(file, 'utf8')));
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
    return { profiles, preferences };
  }
  async function status() {
    try {
      return { profiles, preferences: await read() };
    } catch (error) {
      const sources = { ...defaults.sources, current: false, shelf: false };
      return {
        profiles,
        preferences: { defaultId: defaults.defaultId, sources },
        error: error instanceof Error ? error.message : '无法读取伙伴设置，请重新选择并保存。',
      };
    }
  }
  return { read, save, status };
}
