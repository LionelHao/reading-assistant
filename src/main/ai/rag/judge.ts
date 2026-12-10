import { z } from 'zod';
import { streamModel } from '../../llm.ts';
import type { Message } from '../../types.ts';
import { prompt } from '../prompts/index.ts';

const promptId = 'rag.judge';
const text = z.string().refine((value) => value.trim().length > 0);
// 普通对象只保留声明过的字段，避免把片段路径、版本或检索策略发给评审模型。
const sample = z.object({
  question: text,
  reference: text,
  answer: text,
  sources: z
    .array(z.object({ number: z.int(), text }))
    .min(1)
    .max(5)
    .refine((sources) => sources.every((source, index) => source.number === index + 1)),
});
type Sample = z.infer<typeof sample>;

const verdict = z.strictObject({
  correctness: z.boolean(),
  groundedness: z.boolean(),
  citationSupport: z.boolean(),
  reason: z.string().trim().min(1).max(300),
});
export type Verdict = z.infer<typeof verdict>;

export function judgeMessages(input: Sample): Message[] {
  const parsed = sample.safeParse(input);
  if (!parsed.success) throw new Error('评审需要完整的问题、参考答案、候选回答和本轮编号证据。');
  return [
    { role: 'system', content: prompt(promptId) },
    { role: 'user', content: JSON.stringify(parsed.data) },
  ];
}

export function parseVerdict(content: string): Verdict {
  // 无效评分与 false 是两种结果。错误中也不回显可能含有原文的模型输出。
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error('评审输出不是有效的 JSON。');
  }
  const parsed = verdict.safeParse(value);
  if (!parsed.success) throw new Error('评审输出必须包含三项布尔判断和简短理由。');
  return parsed.data;
}

export async function judgeAnswer(input: Sample, signal: AbortSignal): Promise<Verdict> {
  signal.throwIfAborted();
  const result = await streamModel({
    messages: judgeMessages(input),
    tools: [],
    toolChoice: 'none',
    signal,
    phase: 'judge',
    promptId,
  }).result();
  signal.throwIfAborted();
  if (result.stopReason !== 'stop') throw new Error('模型未完成评审，未记录评分。');
  return parseVerdict(
    result.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join(''),
  );
}
