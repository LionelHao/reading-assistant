import { currentStep, startStep, recordData, endStep } from '../observability/runtime.ts';
import { fuseRanks, rankVectors } from './hybrid.ts';
import { scorePassages, type PairScorer } from './rerank.ts';

type Candidate = { id: number; source: { text: string } };
type Hit = { id: number; score: number; lexicalRank?: number; vectorRank?: number };
type Context = { queryIndex: number; phase: 'initial' | 'supplement' };
type Stage = 'embedding' | 'bm25' | 'vector' | 'fusion' | 'rerank' | 'selection';
type Report = (stage: 'embedding' | 'rerank', state: string) => void;

// Only attach to a traced operation. Background indexing must never start a remote trace.
function begin(name: Stage, context?: Context) {
  if (!currentStep()) return;
  const step = startStep('reading.retrieval.' + name, 'chain');
  if (context) recordData(step, () => ({ inputs: { queryIndex: context.queryIndex, phase: context.phase } }));
  return step;
}

export async function queryVectors(
  questions: string[],
  availability: 'ready' | 'disabled' | 'offline' | 'empty',
  embed: (questions: string[], signal: AbortSignal) => Promise<Float32Array[]>,
  signal?: AbortSignal,
  timeoutMs = 2500,
  report?: Report,
) {
  signal?.throwIfAborted();
  const step = begin('embedding');
  const queryCount = questions.length;
  const finish = (retrievalState: string, vectors: Float32Array[]) => {
    report?.('embedding', retrievalState);
    recordData(step, () => ({ outputs: { retrievalState, queryCount, vectorCount: vectors.length } }));
    endStep(step, { queryCount, retrievalState }, signal?.aborted ? 'cancelled' : 'complete');
    signal?.throwIfAborted();
    return vectors;
  };
  if (availability !== 'ready' || !queryCount) return finish(queryCount ? availability : 'empty', []);
  const timeout = AbortSignal.timeout(timeoutMs);
  const budget = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let vectors: Float32Array[];
  try {
    vectors = await embed(questions, budget);
    budget.throwIfAborted();
  } catch {
    return finish(signal?.aborted ? 'cancelled' : timeout.aborted ? 'timeout' : 'fallback', []);
  }
  return finish('ok', vectors);
}

function rankedStage(
  name: 'bm25' | 'vector' | 'fusion',
  context: Context,
  work: () => Hit[],
  enabled = true,
) {
  const step = begin(name, context);
  try {
    const hits = enabled ? work() : [];
    const retrievalState = enabled ? 'ok' : 'skipped';
    recordData(step, () => ({
      outputs: {
        retrievalState,
        candidates: hits.map(({ id, score, lexicalRank, vectorRank }, i) => ({
          id,
          rank: i + 1,
          score,
          lexicalRank,
          vectorRank,
        })),
      },
    }));
    endStep(step, { candidateCount: hits.length, retrievalState });
    return hits;
  } catch (error) {
    endStep(step, {}, 'failed');
    throw error;
  }
}

export function shelfRanks(context: Context, terms?: () => Hit[], dense?: () => Iterable<Hit>) {
  const lexical = rankedStage('bm25', context, () => terms?.() ?? [], !!terms);
  const vectors = rankedStage('vector', context, () => rankVectors(dense?.() ?? [], 0.38, 30), !!dense);
  // The original shelf used 35 + zero-based rank. The common API counts from 1.
  return rankedStage('fusion', context, () => fuseRanks(lexical, vectors, 34));
}

const activeScorers = new WeakSet<PairScorer>();

// A multi-part question shares one deadline. Do not load several copies of the local model.
export function shelfReranker(score?: PairScorer, timeoutMs = 22000, report?: Report) {
  let deadline: AbortSignal | undefined;
  return async function rerank<T extends Candidate>(
    query: string,
    candidates: T[],
    context: Context,
    signal?: AbortSignal,
    pinned = 0,
  ): Promise<T[]> {
    signal?.throwIfAborted();
    const step = begin('rerank', context);
    const batch = candidates.slice(pinned, pinned + 8);
    const finish = (retrievalState: string, scores: number[] = []) => {
      report?.('rerank', retrievalState);
      const ranked = batch
        .map((hit, i) => ({ hit, score: scores[i] ?? 0, index: i }))
        .sort((a, b) => b.score - a.score || a.index - b.index);
      recordData(step, () => ({
        inputs: { pinned, candidateCount: batch.length },
        outputs: {
          retrievalState,
          candidates: ranked.map(({ hit, score, index }, i) => ({
            id: hit.id,
            inputRank: pinned + index + 1,
            rank: pinned + i + 1,
            score: scores.length ? score : undefined,
          })),
        },
      }));
      endStep(
        step,
        { candidateCount: batch.length, retrievalState },
        signal?.aborted ? 'cancelled' : 'complete',
      );
      signal?.throwIfAborted();
      return scores.length
        ? [
            ...candidates.slice(0, pinned),
            ...ranked.map(({ hit }) => hit),
            ...candidates.slice(pinned + batch.length),
          ]
        : candidates;
    };
    if (!score) return finish('disabled');
    if (batch.length < 2) return finish('skipped');
    if (activeScorers.has(score)) return finish('busy');
    deadline ??= AbortSignal.timeout(timeoutMs);
    if (deadline.aborted) return finish('timeout');
    const budget = signal ? AbortSignal.any([deadline, signal]) : deadline;
    activeScorers.add(score);
    let scores: number[];
    try {
      scores = await scorePassages(
        query,
        batch.map((c) => c.source.text),
        budget,
        score,
      );
      budget.throwIfAborted();
    } catch {
      return finish(signal?.aborted ? 'cancelled' : deadline.aborted ? 'timeout' : 'fallback');
    } finally {
      activeScorers.delete(score);
    }
    return finish('ok', scores);
  };
}

export function chooseEvidence<T extends Candidate>(
  context: Context,
  candidates: T[],
  select: (reject: (id: number, reason: 'duplicate' | 'document_cap' | 'stale') => void) => T[],
) {
  const step = begin('selection', context);
  const reasons = new Map<number, string>();
  try {
    const selected = select((id, reason) => reasons.set(id, reason));
    recordData(step, () => {
      const ids = new Set([...candidates, ...selected].map((row) => row.id));
      const ranks = new Map(selected.map(({ id }, i) => [id, i + 1]));
      return {
        outputs: {
          decisions: [...ids].map((id) => ({
            id,
            rank: ranks.get(id),
            reason: ranks.has(id) ? 'selected' : (reasons.get(id) ?? 'limit'),
          })),
        },
      };
    });
    endStep(step, {
      candidateCount: candidates.length,
      retainedCount: selected.length,
      retrievalState: 'ok',
    });
    return selected;
  } catch (error) {
    endStep(step, {}, 'failed');
    throw error;
  }
}
