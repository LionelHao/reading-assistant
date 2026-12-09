import { citationNumbers } from '../../../shared/citations.js';
import { streamModel } from '../../llm.ts';
import type { Message } from '../../types.ts';
import { prompt } from '../prompts/index.ts';
import type { ChunkMetadata, RagChunk } from './split.ts';

const promptId = 'rag.answer';
const maxSources = 5;
type Source = Pick<
  ChunkMetadata,
  'source' | 'version' | 'page' | 'lineStart' | 'lineEnd' | 'start' | 'end'
> & {
  number: number;
  text: string;
};

export function prepareEvidence(question: string, hits: RagChunk[]) {
  if (!question.trim()) throw new Error('请输入要查询的问题。');
  const sources: Source[] = [];
  const seen = new Set<string>();
  for (const { id, pageContent, metadata } of hits) {
    if (!id || seen.has(id) || !pageContent.trim()) continue;
    seen.add(id);
    const { source, version, page, lineStart, lineEnd, start, end } = metadata;
    sources.push({
      number: sources.length + 1,
      text: pageContent,
      source,
      version,
      page,
      lineStart,
      lineEnd,
      start,
      end,
    });
    if (sources.length === maxSources) break;
  }
  return { question: question.trim(), sources };
}

type Evidence = ReturnType<typeof prepareEvidence>;

export function answerMessages(input: Evidence): Message[] {
  // 路径、版本、坐标留给本地核对，模型只需要本轮编号和原文。
  const sources = input.sources.map(({ number, text }) => ({ number, text }));
  return [
    { role: 'system', content: prompt(promptId) },
    { role: 'user', content: JSON.stringify({ question: input.question, sources }) },
  ];
}

export async function generateAnswer(input: Evidence, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!input.sources.length) return '';
  const result = await streamModel({
    messages: answerMessages(input),
    tools: [],
    toolChoice: 'none',
    signal,
    phase: 'answer',
    promptId,
  }).result();
  signal.throwIfAborted();
  if (result.stopReason !== 'stop') throw new Error('模型未完成回答，已停止本轮问答。');
  return result.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

export function verifyAnswer(
  { sources }: Evidence,
  draft: string,
): { status: 'answered' | 'insufficient' | 'invalid'; answer: string; sources: Source[] } {
  const answer = draft.trim();
  if (!sources.length || answer === '证据不足') {
    return { status: 'insufficient', answer: '本轮证据不足，请调整问题或检查资料范围。', sources };
  }
  const numbers = citationNumbers(answer);
  // 不能只检查识别成功的编号，避免一条正确引用掩盖另一条格式错误的引用。
  const prose = answer.normalize('NFKC').replace(/\[[1-9]\d*\]|【[1-9]\d*】/gu, '');
  if (
    !numbers.size ||
    [...numbers].some((n) => n < 1 || n > sources.length) ||
    /[\[\]【】]/u.test(prose) ||
    !/[\p{L}\p{N}]/u.test(prose)
  ) {
    return { status: 'invalid', answer: '回答缺少有效引用或包含无效编号，已隐藏草稿。', sources };
  }
  return { status: 'answered', answer, sources };
}
