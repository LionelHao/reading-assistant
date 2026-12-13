import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { profileSchema } from '../../application/companion-input.ts';
import { type Companion } from '../../domain/companions.ts';
import { promptRoot } from './catalog.ts';
import { prompt, promptMetadata } from './index.ts';

/** IDs bind local role files. Neither a display name nor input from the window can supply a template. */
export function registerCompanions(value: unknown, metadata = promptMetadata): Companion[] {
  const profiles = z.array(profileSchema).min(1).parse(value);
  for (const key of ['id', 'name'] as const) {
    if (new Set(profiles.map((entry) => entry[key])).size !== profiles.length)
      throw new Error('阅读伙伴的标识和名称必须唯一。');
  }
  return profiles.map((profile) => {
    if (['speak', 'explore', 'suggest', 'memory', 'reflection'].includes(profile.id))
      throw new Error('该标识已用于讨论规则。');
    const promptId = 'companions.' + profile.id;
    return { ...profile, promptId, version: metadata(promptId).version };
  });
}

export const roster = registerCompanions(
  JSON.parse(readFileSync(join(promptRoot, 'companions/profiles.json'), 'utf8')),
);
for (const profile of roster) prompt(profile.promptId);
