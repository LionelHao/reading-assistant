import { z } from 'zod';
import { profileSchema } from '../../application/companion-input.ts';
import type { Companion } from '../../domain/companions.ts';

const sharedRules = new Set(['speak', 'explore', 'suggest', 'memory', 'reflection', 'identity']);

export function isCompanionSoul(promptId: string) {
  return promptId.startsWith('companions.') && !sharedRules.has(promptId.slice('companions.'.length));
}

/** Only the local roster supplies identities. Its first entry is the initial default. */
export function buildRoster(value: unknown, metadata: (id: string) => { version: number }): Companion[] {
  const profiles = z.array(profileSchema).min(1).parse(value);
  for (const key of ['id', 'name'] as const) {
    if (new Set(profiles.map((entry) => entry[key])).size !== profiles.length)
      throw new Error('阅读伙伴的标识和名称必须唯一。');
  }
  return profiles.map((profile) => {
    if (sharedRules.has(profile.id)) throw new Error('该伙伴标识已用于讨论规则。');
    const promptId = 'companions.' + profile.id;
    return { ...profile, promptId, version: metadata(promptId).version };
  });
}
