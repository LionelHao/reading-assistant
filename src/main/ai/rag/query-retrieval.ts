import type { DatabaseSync } from 'node:sqlite';
import { runQueryGraph, type QueryMode } from './query-graph.ts';
import { ProjectRetriever } from './retriever.ts';
import type { RagChunk } from './split.ts';
import type { VectorModel } from './store.ts';

// 预览与实验使用同一个检索端口。来源只能由调用方给定，改写模型无权改变。
export function queryRetrieval(
  db: DatabaseSync,
  chunks: RagChunk[],
  model: VectorModel,
  signal: AbortSignal,
  source?: string,
) {
  return (question: string, mode: QueryMode) =>
    runQueryGraph(
      question,
      mode,
      (query, denseText) => {
        const retriever = new ProjectRetriever(db, chunks, {
          candidates: true,
          source,
          signal,
          denseText,
          embeddings: async () => model,
        });
        return retriever.invoke(query, { signal });
      },
      signal,
    );
}
