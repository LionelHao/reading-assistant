// Storage adapters choose the authorized rows, per-lane depth and thresholds.
// Scores are comparable within a lane only. Fusion uses one-based ranks.
type Id = string | number;
export type Scored<T extends Id> = { id: T; score: number };
export type Fused<T extends Id> = Scored<T> & { lexicalRank?: number; vectorRank?: number };

/** Both adapters normalize vectors before indexing and before querying. */
export function cosine(left: ArrayLike<number>, right: ArrayLike<number>): number {
  if (!left.length || left.length !== right.length) throw new Error('向量尺寸不匹配。');
  let score = 0;
  for (let i = 0; i < left.length; i++) score += left[i] * right[i];
  if (!Number.isFinite(score)) throw new Error('向量分数无效。');
  return score;
}

export function rankVectors<T extends Id>(hits: Iterable<Scored<T>>, threshold: number, depth: number) {
  if (!Number.isFinite(threshold) || !Number.isSafeInteger(depth) || depth < 0)
    throw new RangeError('向量检索阈值或深度无效。');
  // Candidates can stream from SQLite. Retain only this lane's small window,
  // inserting equal scores after existing ties to preserve the input order.
  const ranked: Scored<T>[] = [];
  if (!depth) return ranked;
  for (const hit of hits) {
    if (!Number.isFinite(hit.score) || hit.score < threshold) continue;
    if (ranked.length === depth && hit.score <= ranked[depth - 1].score) continue;
    let pos = ranked.length;
    while (pos && ranked[pos - 1].score < hit.score) pos--;
    ranked.splice(pos, 0, hit);
    if (ranked.length > depth) ranked.pop();
  }
  return ranked;
}

/** Each lane casts at most one vote per ID. Map and stable sort preserve first sight on ties. */
export function fuseLists<T extends Id>(lists: readonly (readonly T[])[], k: number) {
  if (!Number.isFinite(k) || k < 0) throw new RangeError('融合常数无效。');
  const hits = new Map<T, Scored<T> & { ranks: number[] }>();
  for (const [lane, ids] of lists.entries()) {
    let rank = 0;
    for (const id of ids) {
      let hit = hits.get(id);
      if (!hit) {
        hit = { id, score: 0, ranks: [] };
        hits.set(id, hit);
      }
      if (hit.ranks[lane] !== undefined) continue;
      hit.ranks[lane] = ++rank;
      hit.score += 1 / (k + rank);
    }
  }
  return [...hits.values()].sort((a, b) => b.score - a.score);
}

/** Inputs already follow each lane's ranking, including SQL's BM25 tie order. */
export function fuseRanks<T extends Id>(
  lexical: readonly Scored<T>[],
  dense: readonly Scored<T>[],
  k: number,
): Fused<T>[] {
  const lists = [lexical, dense].map((hits) => hits.map(({ id }) => id));
  return fuseLists(lists, k).map(({ id, score, ranks: [lexicalRank, vectorRank] }) => ({
    id,
    score,
    ...(lexicalRank !== undefined && { lexicalRank }),
    ...(vectorRank !== undefined && { vectorRank }),
  }));
}
