import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { projectRoot } from './documents.ts';
import type { RagChunk } from './split.ts';

export type PairScorer = (question: string, passages: string[], signal: AbortSignal) => Promise<unknown>;

const assets = projectRoot.endsWith('.app/Contents/Resources/app')
  ? join(homedir(), 'Library/Application Support/阅读助理/reranker')
  : join(projectRoot, '.reading-rag/reranker');
const python = join(assets, '.venv/bin/python');
const args = ['-I', join(projectRoot, 'scripts/reranker.py')];
const requiredFiles = [
  args[1],
  ...[
    'config.json',
    'tokenizer_config.json',
    'special_tokens_map.json',
    'tokenizer.json',
    'model.safetensors',
  ].map((name) => join(assets, 'model', name)),
];

// A status query must not launch Python or load weights. Runtime failures still degrade.
export function hasLocalReranker(): boolean {
  try {
    accessSync(python, constants.X_OK);
    if (!statSync(python).isFile()) return false;
    return requiredFiles.every((file) => {
      accessSync(file, constants.R_OK);
      return statSync(file).isFile();
    });
  } catch {
    return false;
  }
}

const env = {
  HF_HUB_OFFLINE: '1',
  HF_HUB_DISABLE_TELEMETRY: '1',
  TOKENIZERS_PARALLELISM: 'false',
  LANG: 'en_US.UTF-8',
};

// 模型只接收问题和候选正文。进程参数、环境与报错都不携带密钥或检索内容。
export const localReranker: PairScorer = async (question, passages, signal) => {
  signal.throwIfAborted();
  const timeout = AbortSignal.timeout(180_000);
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        python,
        args,
        {
          cwd: projectRoot,
          env,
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

function startWorker() {
  return spawn(python, [...args, '--worker'], {
    cwd: projectRoot,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
}

/** A single NDJSON exchange at a time. A failed or cancelled exchange retires
 * its process, so late output can never answer a different client's question. */
export function createWarmReranker(idleMs = 30_000) {
  type Worker = ReturnType<typeof startWorker>;
  let process: Worker | undefined;
  let pending: { resolve: (result: unknown) => void; reject: (error: Error) => void } | undefined;
  let idle: NodeJS.Timeout | undefined;
  let closed = false;
  const unavailable = () => new Error('本机 BGE 重排暂不可用。');

  function stop(worker: Worker, reason = unavailable()) {
    if (worker !== process) return;
    clearTimeout(idle);
    process = undefined;
    pending?.reject(reason);
    pending = undefined;
    worker.kill('SIGKILL');
  }

  function open() {
    const worker = startWorker();
    const fail = () => stop(worker);
    worker.on('error', fail);
    worker.once('exit', fail);
    worker.stdin.on('error', fail);
    worker.stdout.on('error', fail);
    let output = '';
    worker.stdout.setEncoding('utf8').on('data', (data: string) => {
      if (worker !== process) return;
      output += data;
      if (!pending || output.length > 16384) return fail();
      if (!output.includes('\n')) return;
      try {
        const value: unknown = JSON.parse(output);
        output = '';
        pending.resolve(value);
        pending = undefined;
        idle = setTimeout(fail, idleMs);
        idle.unref();
      } catch {
        fail();
      }
    });
    return worker;
  }

  const score: PairScorer = async (question, passages, signal) => {
    signal.throwIfAborted();
    if (closed || pending) throw unavailable();
    clearTimeout(idle);
    const worker = (process ??= open());
    const budget = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    const abort = () => stop(worker, budget.reason);
    budget.addEventListener('abort', abort, { once: true });
    try {
      const result = await new Promise<unknown>((resolve, reject) => {
        pending = { resolve, reject };
        worker.stdin.write(JSON.stringify({ question, passages }) + '\n');
      });
      budget.throwIfAborted();
      return result;
    } catch {
      stop(worker);
      budget.throwIfAborted();
      throw unavailable();
    } finally {
      budget.removeEventListener('abort', abort);
    }
  };
  return {
    score,
    close() {
      closed = true;
      if (process) stop(process);
    },
  };
}

/** Keep input order. The calling workflow decides whether a failure permits fallback. */
export async function scorePassages(
  question: string,
  passages: string[],
  signal: AbortSignal,
  score: PairScorer = localReranker,
): Promise<number[]> {
  signal.throwIfAborted();
  if (!passages.length) return [];
  if (passages.length > 30) throw new Error('重排候选超过 30 条。');
  if (!question.trim() || question.length > 1000 || passages.some((text) => !text.trim()))
    throw new Error('重排问题或候选内容无效。');

  // The local process honours cancellation. Also bound the wait for injected
  // scorers that ignore their signal; a late result must never replace a fallback.
  let abort: (() => void) | undefined;
  try {
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    const task = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return score(question, passages, signal);
    });
    const raw = await Promise.race([task, cancelled]);
    signal.throwIfAborted();
    const parsed = z.array(z.number().finite()).length(passages.length).safeParse(raw);
    if (!parsed.success) throw new Error('重排分数无效或与候选数量不一致。');
    return parsed.data;
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

export async function rerank(
  question: string,
  candidates: RagChunk[],
  signal: AbortSignal,
  score: PairScorer = localReranker,
) {
  const scores = await scorePassages(
    question,
    candidates.map((doc) => doc.pageContent),
    signal,
    score,
  );
  // 分数只改变顺序。原始 Document 保留引用坐标，同分时沿用融合名次。
  return candidates
    .map((doc, i) => ({ doc, rank: i + 1, score: scores[i] }))
    .sort((a, b) => b.score - a.score || a.rank - b.rank)
    .slice(0, 5);
}
