import { buildRoster } from './companion-registry.ts';
import { promptMetadata, roster } from './index.ts';

export { roster } from './index.ts';

/** Synthetic/offline hosts can use the bundled directory without touching a user home. */
export const bundledCompanions = {
  snapshot: () => roster.map((profile) => ({ ...profile })),
  partnerNames: () => roster.map((profile) => profile.name),
};

/** IDs bind local role files. Neither a display name nor input from the window can supply a template. */
export function registerCompanions(value: unknown, metadata = promptMetadata) {
  return buildRoster(value, metadata);
}
