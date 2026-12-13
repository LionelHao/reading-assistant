import '../observability/bootstrap.ts';
import type { DatabaseSync } from 'node:sqlite';
import { BaseRetriever } from '@langchain/core/retrievers';
import { z } from 'zod';
import { localEmbeddings } from './embeddings.ts';
import { cosine, fuseLists, fuseRanks, rankVectors, type Scored } from './hybrid.ts';
import type { ChunkMetadata, RagChunk } from './split.ts';
import { readVector, tokens, type VectorModel } from './store.ts';

type Options = {
  mode?: 'keyword' | 'vector' | 'hybrid';
  candidates?: boolean;
  denseText?: string;
  source?: string;
  signal?: AbortSignal;
  embeddings?: (signal?: AbortSignal) => Promise<VectorModel>;
  onFallback?: (reason: string) => void;
};
const rowSchema = z.object({ id: z.string(), model: z.string().nullable(), vector: z.string().nullable() });
const querySchema = z.string().max(1000).trim().min(1);

// 每个问法共享同一受限检索端口。跨问法按片段 ID 融合，保留第一次出现的原始 Document。
export class MultiQueryRetriever extends BaseRetriever<ChunkMetadata> {
  lc_namespace = ['reading', 'rag', 'multi_query'];
  private readonly retrieve: (query: string) => Promise<RagChunk[]>;
  private readonly variants: string[];
  private readonly signal: AbortSignal;

  constructor(retrieve: (query: string) => Promise<RagChunk[]>, variants: string[], signal: AbortSignal) {
    super();
    this.retrieve = retrieve;
    this.variants = variants;
    this.signal = signal;
  }

  override async _getRelevantDocuments(question: string): Promise<RagChunk[]> {
    this.signal.throwIfAborted();
    const parsed = z.array(querySchema).max(2).safeParse(this.variants);
    if (!parsed.success || !querySchema.safeParse(question).success)
      throw new Error('多问检索仅允许原问及最多两个变体，每条需要 1 到 1000 个字符。');
    const seen = new Set<string>();
    const docs = new Map<string, RagChunk>();
    const ranks: string[][] = [];
    for (const query of [question, ...parsed.data]) {
      const key = query.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      this.signal.throwIfAborted();
      const hits = await this.retrieve(query);
      this.signal.throwIfAborted();
      const ids: string[] = [];
      for (const hit of hits.slice(0, 30)) {
        const { id } = hit;
        if (typeof id !== 'string' || !id.trim()) throw new Error('多问检索结果缺少片段 ID。');
        if (!docs.has(id)) docs.set(id, hit);
        ids.push(id);
      }
      ranks.push(ids);
    }
    return fuseLists(ranks, 60)
      .slice(0, 30)
      .flatMap(({ id }) => docs.get(id) ?? []);
  }
}

export class ProjectRetriever extends BaseRetriever<ChunkMetadata> {
  lc_namespace = ['reading', 'rag', 'retriever'];
  private readonly db: DatabaseSync;
  private readonly chunks: RagChunk[];
  private readonly options: Options;
  constructor(db: DatabaseSync, chunks: RagChunk[], options: Options = {}) {
    super();
    this.db = db;
    this.chunks = chunks;
    this.options = options;
  }
  override async _getRelevantDocuments(question: string): Promise<RagChunk[]> {
    const {
      mode = 'hybrid',
      candidates,
      denseText,
      source,
      signal,
      embeddings = localEmbeddings,
      onFallback,
    } = this.options;
    signal?.throwIfAborted();
    if (denseText !== undefined && (mode === 'keyword' || !querySchema.safeParse(denseText).success))
      throw new Error('HyDE 需要向量检索和 1 到 1000 个字符的假设文档。');
    if (candidates && mode !== 'hybrid') throw new Error('重排候选仅支持混合检索。');
    // 先扩大每路的深度。仅扩大融合结果上限时，两路的重复项会挤占候选名额。
    const depth = candidates ? 30 : 15;
    if (!question.trim() || question.length > 1000) throw new Error('请输入 1 到 1000 个字符的问题。');
    const scoped = this.chunks.filter((c) => source === undefined || c.metadata.source === source);
    if (!scoped.length) return [];
    const docs = new Map(scoped.map((c) => [c.id, c]));
    const rows = this.db
      .prepare('SELECT id,model,vector FROM chunks WHERE (? IS NULL OR source=?)')
      .all(source ?? null, source ?? null)
      .map((row) => rowSchema.parse(row));
    if (rows.length !== docs.size || rows.some((r) => !docs.has(r.id)))
      throw new Error('资料已变动，请先重新运行 index。');

    let lexical: Scored<string>[] = [];
    let dense: Scored<string>[] = [];
    const words = [...new Set(tokens(question))].slice(0, 64);
    if (mode !== 'vector' && words.length) {
      // 连续汉字只索引相邻字对，纯单字查询在已授权的原文中匹配。
      if (words.every((word) => /^\p{Script=Han}$/u.test(word))) {
        lexical = scoped
          .flatMap(({ id, pageContent }) =>
            id && words.some((word) => pageContent.includes(word)) ? [{ id, score: 1 }] : [],
          )
          .slice(0, depth);
      } else {
        const query = words.map((word) => '"' + word + '"').join(' OR ');
        const matches = this.db
          .prepare(
            'SELECT id,rank FROM terms WHERE terms MATCH ? AND (? IS NULL OR source=?) ORDER BY rank,rowid LIMIT ?',
          )
          .all(query, source ?? null, source ?? null, depth);
        lexical = matches.map((row) => ({ id: z.string().parse(row.id), score: z.number().parse(row.rank) }));
      }
    }
    if (mode !== 'keyword') {
      try {
        if (!rows[0].model) throw new Error('索引没有向量。');
        const model = await embeddings(signal);
        if (rows.some((row) => row.model !== model.fingerprint)) throw new Error('模型版本改变。');
        // HyDE 的假设文档仅作向量输入。词项来自原问，所有返回值仍取自限定范围内的切片。
        const query = await model.embedQuery(denseText ?? question);
        signal?.throwIfAborted();
        const hits = rows.map((row) => ({ id: row.id, score: cosine(readVector(row.vector), query) }));
        dense = rankVectors(hits, 0.45, depth);
      } catch {
        signal?.throwIfAborted();
        if (mode === 'vector' || candidates || denseText !== undefined)
          throw new Error('向量检索不可用，请检查本机模型并重新建库。');
        onFallback?.('向量不可用或模型版本不一致，本次仅用关键词检索。');
      }
    }
    return fuseRanks(lexical, dense, 60)
      .slice(0, candidates ? 30 : 5)
      .flatMap(({ id }) => docs.get(id) ?? []);
  }
}
