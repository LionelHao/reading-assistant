import '../src/main/ai/observability/bootstrap.ts';
import { projectDocuments } from '../src/main/ai/rag/documents.ts';

import { splitDocuments } from '../src/main/ai/rag/split.ts';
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
      chunks
        .slice(0, 6)
        .map(({ metadata: m }) => ({
          source: m.source,
          start: m.start,
          end: m.end,
          lineStart: m.lineStart,
          lineEnd: m.lineEnd,
        })),
    );
    return;
  }
  throw new Error('用法见 docs/rag-tutorial/README.md');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
