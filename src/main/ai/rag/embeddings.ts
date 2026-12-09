import '../observability/bootstrap.ts';
import { Embeddings } from '@langchain/core/embeddings';
import { z } from 'zod';

const model = 'bge-m3:latest';
const batchSize = 24;
const tags = z.object({ models: z.array(z.object({ name: z.string(), digest: z.string() })) });
const batch = z.object({
  model: z.literal(model),
  embeddings: z.array(z.array(z.number()).length(1024)),
});

async function request(path: 'tags' | 'embed', signal?: AbortSignal, input?: string[]): Promise<unknown> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(path === 'tags' ? 2500 : 45_000);
  try {
    const response = await fetch(`http://127.0.0.1:11434/api/${path}`, {
      method: input ? 'POST' : 'GET',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: input ? { 'Content-Type': 'application/json' } : undefined,
      body: input ? JSON.stringify({ model, input, truncate: false }) : undefined,
    });
    if (!response.ok) throw new Error('Ollama 请求失败。');
    const result: unknown = await response.json();
    signal?.throwIfAborted();
    return result;
  } catch {
    signal?.throwIfAborted();
    throw new Error('本机 Ollama 服务不可用，请检查服务或使用 --keyword。');
  }
}

function normalize(vector: number[]): number[] {
  const length = Math.hypot(...vector);
  if (!Number.isFinite(length) || length === 0) throw new Error('本机模型返回了无效向量。');
  return vector.map((value) => value / length);
}

class LocalEmbeddings extends Embeddings {
  readonly fingerprint: string;
  private readonly signal?: AbortSignal;

  constructor(digest: string, signal?: AbortSignal) {
    super({ maxRetries: 0 });
    this.fingerprint = `${model}@${digest}`;
    this.signal = signal;
  }

  async embedDocuments(documents: string[]): Promise<number[][]> {
    this.signal?.throwIfAborted();
    const vectors: number[][] = [];
    for (let start = 0; start < documents.length; start += batchSize) {
      const input = documents.slice(start, start + batchSize);
      const result = batch.safeParse(await request('embed', this.signal, input));
      if (!result.success || result.data.embeddings.length !== input.length) {
        throw new Error('本机模型、向量数量或维度不匹配。');
      }
      vectors.push(...result.data.embeddings.map(normalize));
    }
    return vectors;
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.embedDocuments([text]);
    return vector;
  }
}

export async function localEmbeddings(signal?: AbortSignal) {
  const result = tags.safeParse(await request('tags', signal));
  const digest = result.data?.models.find((item) => item.name === model)?.digest;
  if (!digest || !/^(?:sha256:)?[a-f0-9]{64}$/i.test(digest)) {
    throw new Error('未找到有效的 bge-m3:latest，请检查本机模型或使用 --keyword。');
  }
  return new LocalEmbeddings(digest, signal);
}
