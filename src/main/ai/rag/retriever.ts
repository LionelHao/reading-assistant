import '../observability/bootstrap.ts';
import type { DatabaseSync } from 'node:sqlite';
import { BaseRetriever } from '@langchain/core/retrievers';
import { z } from 'zod';
import { localEmbeddings } from './embeddings.ts';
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

// 各路只比较名次。FTS5 的 BM25 与余弦分数没有共同量纲。
function fuse(lists: string[][], depth: number, limit: number) {
  const scores = new Map<string, number>();
  for (const list of lists)
    list.slice(0, depth).forEach((id, index) => scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + index + 1)));
  return [...scores]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id]) => id);
}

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
      const ids = new Set<string>();
      for (const hit of hits.slice(0, 30)) {
        const { id } = hit;
        if (typeof id !== 'string' || !id.trim()) throw new Error('多问检索结果缺少片段 ID。');
        if (!docs.has(id)) docs.set(id, hit);
        ids.add(id);
      }
      ranks.push([...ids]);
    }
    return fuse(ranks, 30, 30).flatMap((id) => docs.get(id) ?? []);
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

    const ranks: string[][] = [];
    const words = [...new Set(tokens(question))].slice(0, 64);
    if (mode !== 'vector' && words.length) {
      // 连续汉字只索引相邻字对，纯单字查询在已授权的原文中匹配。
      if (words.every((word) => /^\p{Script=Han}$/u.test(word))) {
        ranks.push(
          scoped.flatMap(({ id, pageContent }) =>
            id && words.some((word) => pageContent.includes(word)) ? [id] : [],
          ),
        );
      } else {
        const query = words.map((word) => '"' + word + '"').join(' OR ');
        const matches = this.db
          .prepare(
            'SELECT id FROM terms WHERE terms MATCH ? AND (? IS NULL OR source=?) ORDER BY rank,rowid LIMIT ?',
          )
          .all(query, source ?? null, source ?? null, depth);
        ranks.push(matches.map((row) => z.string().parse(row.id)));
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
        const hits = rows.map((row) => {
          const vector = readVector(row.vector);
          const score = vector.reduce((sum, x, i) => sum + x * query[i], 0);
          return { id: row.id, score };
        });
        ranks.push(
          hits
            .filter((hit) => hit.score >= 0.45)
            .sort((a, b) => b.score - a.score)
            .map((hit) => hit.id),
        );
      } catch {
        signal?.throwIfAborted();
        if (mode === 'vector' || candidates || denseText !== undefined)
          throw new Error('向量检索不可用，请检查本机模型并重新建库。');
        onFallback?.('向量不可用或模型版本不一致，本次仅用关键词检索。');
      }
    }
    return fuse(ranks, depth, candidates ? 30 : 5).flatMap((id) => docs.get(id) ?? []);
  }
}
