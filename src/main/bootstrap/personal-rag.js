import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createShelfSearch } from '../shelf-search.js';
import { agentAccess } from '../ai/graphs/agent-access.ts';
import { rankCollection } from '../ai/rag/collection-ranking.ts';
import { createWarmReranker, hasLocalReranker } from '../ai/rag/rerank.ts';
import { pilot } from '../icloud-pilot.js';
import { createRetrieval } from '../application/rag-service.ts';
import { RagError } from '../application/personal-rag.ts';
import { createCatalog, hash } from '../infrastructure/rag-catalog.ts';
import { createRagProjects } from '../infrastructure/rag-projects.ts';
import { loadConfig, serve } from '../infrastructure/rag-http.ts';

export async function startPersonalRag(file, { reranker } = {}) {
  const settings = await loadConfig(file);
  const { home, cloudRoot } = settings;
  const path = join(home, 'indexes', 'shelf.sqlite3');
  const chapterPath = join(home, 'indexes', 'chapter-study.sqlite3');
  const worker = createWarmReranker();
  const service = createRetrieval({
    ...createCatalog(home, cloudRoot, pilot.document),
    ...createRagProjects(join(home, 'indexes', 'dev-brain.sqlite3'), settings.projectRoot),
    access: (query) => agentAccess(query, []).local,
    hash,
    rank: rankCollection,
    async indexedAt() {
      const db = await stat(path);
      const wal = await stat(path + '-wal').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      return new Date(Math.max(db.mtimeMs, wal?.mtimeMs ?? 0)).toISOString();
    },
    hasReranker: () => Boolean(reranker) || hasLocalReranker(),
    openShelf(onStage, vectorCache) {
      try {
        return createShelfSearch(path, null, {
          readOnly: true,
          chapterPath,
          onStage,
          vectorCache,
          reranker: reranker ?? worker.score,
          rerankTimeoutMs: 35000,
        });
      } catch {
        throw new RagError('index_stale');
      }
    },
  });
  try {
    const server = await serve(file, settings, service);
    return {
      origin: server.origin,
      async close() {
        worker.close();
        await server.close();
      },
    };
  } catch (error) {
    service.close();
    worker.close();
    throw error;
  }
}
