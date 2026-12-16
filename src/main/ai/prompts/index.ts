import { loadPromptCatalog } from './catalog.ts';

const catalog = loadPromptCatalog();
export const { prompt, promptMetadata, roster } = catalog;
export const chapterPromptRevision = catalog.manifest.chapterPromptRevision;
export type { PromptMetadata } from './catalog.ts';

/** 仅供跨端宿主注入模板。观测层调用 promptMetadata，避免读到正文。 */
export function promptAsset(id: string) {
  return { ...promptMetadata(id), text: prompt(id) };
}
