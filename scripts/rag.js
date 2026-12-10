import '../src/main/ai/observability/bootstrap.ts';
import { projectDocuments, projectRoot } from '../src/main/ai/rag/documents.ts';

import { splitDocuments } from '../src/main/ai/rag/split.ts';
import { localEmbeddings } from '../src/main/ai/rag/embeddings.ts';

import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// 只有 graph --trace 可以读取用户的追踪模式，compare 的实验发布另行显式开启。
const configuredMode = process.env.READING_LANGSMITH_MODE;
process.env.READING_LANGSMITH_MODE = 'off';
const [command, ...args] = process.argv.slice(2);
async function main() {
  if (command === 'corrective') {
    const { corrective } = await import('../evals/corrective.js');
    await corrective(args);
    return;
  }
  if (command === 'compare') {
    const { compare } = await import('../evals/compare.js');
    await compare(args, configuredMode);
    return;
  }
  if (command === 'eval' && !args.length) {
    const { evaluateRag } = await import('../evals/rag.js');
    const report = await evaluateRag();
    console.table(report.results);
    console.log(
      '前五条命中',
      report.hits + '/' + report.total,
      '空结果检查',
      report.empty,
      '全部通过',
      report.passed,
    );
    if (!report.passed) process.exitCode = 1;
    return;
  }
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
  if (['search', 'ask', 'graph'].includes(command)) {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        keyword: { type: 'boolean' },
        vector: { type: 'boolean' },
        rerank: { type: 'boolean' },
        query: { type: 'string' },
        source: { type: 'string' },
        ...(command === 'graph' ? { trace: { type: 'boolean' } } : {}),
        ...(command !== 'search' ? { generate: { type: 'boolean' } } : {}),
      },
    });
    if (
      positionals.length !== 1 ||
      [values.keyword, values.vector, values.rerank].filter(Boolean).length > 1 ||
      values.source === ''
    )
      throw new Error('请给出一个问题，检索模式只能选一种。');
    const [question] = positionals;
    if (values.query !== undefined && (values.keyword || values.vector || values.trace || values.generate))
      throw new Error('--query 为本机混合检索预览，不支持单路、追踪或真实生成。');
    const envFile = join(projectRoot, '.env');
    if (values.trace) {
      if (configuredMode === undefined) delete process.env.READING_LANGSMITH_MODE;
      else process.env.READING_LANGSMITH_MODE = configuredMode;
    }
    if ((values.generate || values.trace) && existsSync(envFile)) process.loadEnvFile(envFile);
    if (values.trace) {
      const { traceStatus } = await import('../src/main/ai/observability/transport.ts');
      console.warn(traceStatus());
    }
    const { openProjectIndex } = await import('../src/main/ai/rag/store.ts');
    const { ProjectRetriever } = await import('../src/main/ai/rag/retriever.ts');
    const db = openProjectIndex(true);
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort());
    const { signal } = controller;
    try {
      const chunks = splitDocuments(projectDocuments());
      const retriever = new ProjectRetriever(db, chunks, {
        mode: values.keyword ? 'keyword' : values.vector ? 'vector' : 'hybrid',
        source: values.source,
        candidates: values.rerank,
        signal,
        onFallback: console.warn,
      });
      const recall = async (question, signal) => {
        if (values.query === undefined) return retriever.invoke(question, { signal });
        const { queryMode } = await import('../src/main/ai/rag/query-graph.ts');
        const mode = queryMode.safeParse(values.query);
        if (!mode.success) throw new Error('--query 可选 original、rewrite、multi、hyde 或 auto。');
        const { queryRetrieval } = await import('../src/main/ai/rag/query-retrieval.ts');
        const model = await localEmbeddings(signal);
        db.exec('BEGIN');
        const run = queryRetrieval(db, chunks, model, signal, values.source);
        const result = await run(question, mode.data);
        console.warn(
          '查询图',
          result.steps.join(' → '),
          '检索次数',
          result.queries,
          '候选数',
          result.hits.length,
        );
        return result.hits;
      };
      const retrieve = async (query, signal) => {
        const candidates = await recall(query, signal);
        if (!values.rerank) return candidates.slice(0, 5);
        const { rerank } = await import('../src/main/ai/rag/rerank.ts');
        const top = await rerank(query, candidates, signal);
        if (command === 'search') {
          console.log('RRF 候选数', candidates.length);
          console.table(top.map(({ rank, score }, i) => ({ RRF: rank, BGE: i + 1, logit: score })));
        }
        return top.map(({ doc }) => doc);
      };
      if (command === 'graph') {
        const { runRagGraph } = await import('../src/main/ai/rag/graph.ts');
        const { generateAnswer } = await import('../src/main/ai/rag/answer.ts');
        const result = await runRagGraph(
          question,
          { retrieve, generate: values.generate ? generateAnswer : undefined },
          signal,
        );
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const hits = await retrieve(question, signal);
      if (command === 'ask') {
        const { prepareEvidence, answerMessages, generateAnswer, verifyAnswer } =
          await import('../src/main/ai/rag/answer.ts');
        const input = prepareEvidence(question, hits);
        if (input.sources.length && !values.generate) {
          const locations = input.sources.map(({ number, source, lineStart, lineEnd, version }) => ({
            number,
            source,
            lineStart,
            lineEnd,
            version,
          }));
          console.log(
            JSON.stringify({ status: 'preview', locations, messages: answerMessages(input) }, null, 2),
          );
        } else {
          const draft = await generateAnswer(input, signal);
          console.log(JSON.stringify(verifyAnswer(input, draft), null, 2));
        }
        return;
      }
      if (!hits.length) console.log('没有匹配的证据。');
      hits.forEach(({ metadata: m, pageContent }, i) =>
        console.log('[' + (i + 1) + ']', m.source, m.lineStart + '-' + m.lineEnd, '\n' + pageContent),
      );
    } finally {
      db.close();
      if (values.trace) {
        const { pendingTraces } = await import('../src/main/ai/observability/transport.ts');
        await Promise.allSettled(pendingTraces());
      }
    }
    return;
  }
  throw new Error('用法见 docs/rag-tutorial/README.md');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
