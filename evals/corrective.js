import { parseArgs } from 'node:util';
import { runCorrective } from '../src/main/ai/rag/corrective.ts';
import { queryRetrieval } from '../src/main/ai/rag/query-retrieval.ts';
import { prepareEvidence } from '../src/main/ai/rag/answer.ts';
import { mockDraft } from '../src/main/ai/rag/reflection.ts';
import { limitsSchema } from '../src/main/ai/rag/token-budget.ts';
import { localEmbeddings } from '../src/main/ai/rag/embeddings.ts';
import { openProjectIndex } from '../src/main/ai/rag/store.ts';
import { projectDocuments } from '../src/main/ai/rag/documents.ts';
import { splitDocuments } from '../src/main/ai/rag/split.ts';

function integer(value) {
  if (value === undefined) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(value)) throw new Error('预算必须为非负整数。');
  return Number(value);
}

export async function corrective(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      source: { type: 'string' },
      'max-retries': { type: 'string' },
      'token-budget': { type: 'string' },
      'mock-miscite': { type: 'boolean' },
    },
  });
  if (positionals.length !== 1 || !positionals[0].trim() || values.source === '')
    throw new Error('请给出一个问题和有效的资料范围。');
  const limits = limitsSchema.safeParse({
    maxRetries: integer(values['max-retries']),
    tokenBudget: integer(values['token-budget']),
  });
  if (!limits.success) throw new Error('重试次数范围为 0 到 2，模拟 Token 预算范围为 0 到 64000。');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const db = openProjectIndex(true);
  process.once('SIGINT', cancel);
  try {
    const { signal } = controller;
    const model = await localEmbeddings(signal);
    const search = queryRetrieval(db, splitDocuments(projectDocuments()), model, signal, values.source);
    db.exec('BEGIN');
    const { rounds, best, ...result } = await runCorrective(
      positionals[0],
      {
        retrieve: async (query) => (await search(query, 'original')).hits,
        draft: (input, revising) => {
          const text = mockDraft(input, revising);
          return values['mock-miscite'] && !revising ? text.replace(/\[1\]$/, '[2]') : text;
        },
      },
      signal,
      limits.data,
    );
    console.log(
      JSON.stringify(
        {
          simulation: true,
          ...result,
          coverage: rounds.map((r) => r.grade.coverage),
          selected: rounds.indexOf(best) + 1,
          sources: prepareEvidence(positionals[0], best.hits).sources.map(
            ({ number, source, lineStart, lineEnd, version }) => ({
              number,
              source,
              lineStart,
              lineEnd,
              version,
            }),
          ),
        },
        null,
        2,
      ),
    );
  } finally {
    process.removeListener('SIGINT', cancel);
    db.close();
  }
}
