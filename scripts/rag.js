import '../src/main/ai/observability/bootstrap.ts';
import { projectDocuments } from '../src/main/ai/rag/documents.ts';

import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { localEmbeddings } from '../src/main/ai/rag/embeddings.ts';

import { parseArgs } from 'node:util';
process.env.READING_LANGSMITH_MODE = 'off';
const [command, ...args] = process.argv.slice(2);
async function main() {
  if (command === 'documents' && !args.length) {
    const pages = projectDocuments();
    console.table(
      pages.map(({ pageContent, metadata }) => ({
        source: metadata.source,
        version: metadata.version.slice(0, 10),
        length: pageContent.length,
      })),
    );
    return;
  }
  if (command === 'split' && !args.length) {
    const chunks = splitDocuments(projectDocuments());
    console.log('片段总数', chunks.length);
    console.table(
      chunks.slice(0, 6).map(({ metadata: m }) => ({
        source: m.source,
        start: m.start,
        end: m.end,
        lineStart: m.lineStart,
        lineEnd: m.lineEnd,
      })),
    );
    return;
  }
  if (command === 'embed' && !args.length) {
    const model = await localEmbeddings();
    const samples = splitDocuments(projectDocuments()).slice(0, 2);
    const vectors = await model.embedDocuments(samples.map((c) => c.pageContent));
    console.log({ model: model.fingerprint, count: vectors.length, dimension: vectors[0]?.length });
    return;
  }
  if (command === 'index' && (!args.length || (args.length === 1 && args[0] === '--keyword'))) {
    const { openProjectIndex, buildIndex } = await import('../src/main/ai/rag/store.ts');
    const model = args.length ? undefined : await localEmbeddings();
    const db = openProjectIndex();
    try {
      console.log(await buildIndex(db, splitDocuments(projectDocuments()), model));
    } finally {
      db.close();
    }
    return;
  }
  if (command === 'search') {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        keyword: { type: 'boolean' },
        vector: { type: 'boolean' },
        source: { type: 'string' },
      },
    });
    if (positionals.length !== 1 || (values.keyword && values.vector) || values.source === '')
      throw new Error('请给出一个问题，检索模式只能选一种。');
    const [question] = positionals;
    const { openProjectIndex } = await import('../src/main/ai/rag/store.ts');
    const { ProjectRetriever } = await import('../src/main/ai/rag/retriever.ts');
    const db = openProjectIndex(true);
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort());
    const { signal } = controller;
    try {
      const retriever = new ProjectRetriever(db, splitDocuments(projectDocuments()), {
        mode: values.keyword ? 'keyword' : values.vector ? 'vector' : 'hybrid',
        source: values.source,
        signal,
        onFallback: console.warn,
      });
      const retrieve = (query, signal) => retriever.invoke(query, { signal });
      const hits = await retrieve(question, signal);
      if (!hits.length) console.log('没有匹配的证据。');
      hits.forEach(({ metadata: m, pageContent }, i) =>
        console.log('[' + (i + 1) + ']', m.source, m.lineStart + '-' + m.lineEnd, '\n' + pageContent),
      );
    } finally {
      db.close();
    }
    return;
  }
  throw new Error('用法见 docs/rag-tutorial/README.md');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
