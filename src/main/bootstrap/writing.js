import { join } from 'node:path';
import { runWriting } from '../ai/graphs/writing.ts';
import { createWritingService } from '../application/writing-service.ts';
import { createWritingPublication } from '../application/writing-publication.ts';
import { openWritingDatabase } from '../infrastructure/writing-database.ts';
import { createWritingSources } from '../infrastructure/writing-sources.js';

export function createWriting({
  home,
  library,
  shelf,
  portable,
  projects,
  sync,
  publisher,
  companionRegistry,
  highlightAccess,
  modelSettings,
}) {
  if (process.env.READING_WRITING_DISABLED === '1') return null;
  let store;
  try {
    store = openWritingDatabase(join(home, 'writing.sqlite3'));
    const publication = createWritingPublication({
      read: store.read,
      load: store.load,
      save: store.persist,
      published: store.published,
      publisher,
    });
    return createWritingService({
      store,
      publication,
      ...createWritingSources({ library, shelf, portable, projects, store, sync }),
      partner: companionRegistry.get,
      highlightAccess,
      async generate(input) {
        await modelSettings.ready;
        return runWriting(input);
      },
    });
  } catch (error) {
    store?.close();
    console.warn('写作库未能打开，已保留原文件。阅读功能仍可使用。', error.code || '');
    return null;
  }
}
