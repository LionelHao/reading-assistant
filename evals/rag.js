import '../src/main/ai/observability/bootstrap.ts';
import { DatabaseSync } from 'node:sqlite';
import { projectDocuments } from '../src/main/ai/rag/documents.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { buildIndex } from '../src/main/ai/rag/store.ts';
import { ProjectRetriever } from '../src/main/ai/rag/retriever.ts';
import { prepareEvidence, verifyAnswer } from '../src/main/ai/rag/answer.ts';
import { ragDataset } from '../src/main/ai/rag/dataset.ts';

export async function evaluateRag() {
  const db = new DatabaseSync(':memory:');
  try {
    const pages = projectDocuments(),
      chunks = splitDocuments(pages);
    await buildIndex(db, chunks);
    const retriever = new ProjectRetriever(db, chunks, { mode: 'keyword' });
    const results = [];
    for (const { question, source, phrase } of ragDataset) {
      const input = prepareEvidence(question, await retriever.invoke(question));
      const found = input.sources.find((hit) => hit.source === source && hit.text.includes(phrase));
      const original = pages.find((page) => page.metadata.source === source);
      // 用已知短语构造引用，只测编号、定位和拒绝路径，不评价模型回答的事实性。
      const valid =
        found &&
        original &&
        found.version === original.metadata.version &&
        found.text === original.pageContent.slice(found.start, found.end) &&
        verifyAnswer(input, phrase + ' [' + found.number + ']').status === 'answered' &&
        verifyAnswer(input, phrase + ' [99]').status === 'invalid';
      results.push({ question, rank: found?.number ?? null, citation: Boolean(valid) });
    }
    const empty = await retriever.invoke('zxqv987654');
    const hits = results.filter((row) => row.rank !== null).length;
    return {
      results,
      hits,
      total: ragDataset.length,
      empty: empty.length === 0,
      passed: empty.length === 0 && results.every((row) => row.citation),
    };
  } finally {
    db.close();
  }
}
