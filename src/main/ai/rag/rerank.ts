import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { z } from 'zod';
import { projectRoot } from './documents.ts';
import type { RagChunk } from './split.ts';

export type PairScorer = (question: string, passages: string[], signal: AbortSignal) => Promise<unknown>;

// 模型只接收问题和候选正文。进程参数、环境与报错都不携带密钥或检索内容。
export const localReranker: PairScorer = async (question, passages, signal) => {
  signal.throwIfAborted();
  const python = join(projectRoot, '.reading-rag/reranker/.venv/bin/python');
  const timeout = AbortSignal.timeout(180_000);
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        python,
        ['-I', 'scripts/reranker.py'],
        {
          cwd: projectRoot,
          env: { HF_HUB_OFFLINE: '1', TOKENIZERS_PARALLELISM: 'false', LANG: 'en_US.UTF-8' },
          signal: AbortSignal.any([signal, timeout]),
          maxBuffer: 16384,
          killSignal: 'SIGKILL',
        },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
      child.stdin?.on('error', (error) => {
        child.kill('SIGKILL');
        reject(error);
      });
      child.stdin?.end(JSON.stringify({ question, passages }));
    });
    return JSON.parse(output);
  } catch {
    signal.throwIfAborted();
    timeout.throwIfAborted();
    throw new Error('本机 BGE 重排失败，请检查 bash scripts/setup-reranker.sh 的安装结果。');
  }
};

export async function rerank(
  question: string,
  candidates: RagChunk[],
  signal: AbortSignal,
  score: PairScorer = localReranker,
) {
  signal.throwIfAborted();
  if (!candidates.length) return [];
  if (candidates.length > 30) throw new Error('重排候选超过 30 条。');
  const raw = await score(
    question,
    candidates.map((doc) => doc.pageContent),
    signal,
  );
  signal.throwIfAborted();
  const parsed = z.array(z.number().finite()).length(candidates.length).safeParse(raw);
  if (!parsed.success) throw new Error('重排分数无效或与候选数量不一致。');
  // 分数只改变顺序。原始 Document 保留引用坐标，同分时沿用融合名次。
  return candidates
    .map((doc, i) => ({ doc, rank: i + 1, score: parsed.data[i] }))
    .sort((a, b) => b.score - a.score || a.rank - b.rank)
    .slice(0, 5);
}
