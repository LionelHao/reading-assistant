import type { WritingRun } from '../../domain/writing.ts';
import { streamModel } from '../../llm.ts';
import type { Message, ToolCall } from '../../types.ts';
import { prompt } from '../prompts/index.ts';
import type { ToolSpec } from '../tools/registry.ts';

const outputLimits = { discuss: 4096, draft: 8192, suggest: 4096, rewrite: 4096 };

export function writingMessages(input: WritingRun): Message[] {
  const { action, partner, question, title, body, selection } = input;
  if ((action === 'suggest' || action === 'rewrite') && !selection?.trim()) {
    throw new Error('请先选中要修改的文字。');
  }
  // 显式投影，避免把宿主的资料路径、对象标识、来源版本或完整伙伴档案带入模型。
  const persona = JSON.stringify({ name: partner.name, soul: partner.soul });
  return [
    { role: 'system', content: prompt('writing.' + action, { persona }) },
    {
      role: 'user',
      content: JSON.stringify({
        question,
        title,
        body,
        selection,
        history: input.history.map(({ question, reply, name }) => ({ question, reply, name })),
        materials: input.materials.map(({ title, text }) => ({ title, text })),
      }),
    },
  ];
}

export async function validateWritingAccess(input: WritingRun) {
  input.signal.throwIfAborted();
  await input.validate?.();
  input.signal.throwIfAborted();
}

export type WritingResult = { text: string; truncated: boolean };
type Completion = WritingResult | { calls: ToolCall[] };

/** 一次模型调用。只有应用能落盘、决定是否采纳，回调失败立即停流。 */
export async function writingCompletion(
  input: WritingRun,
  messages: Message[],
  tools: ToolSpec[],
): Promise<Completion> {
  await validateWritingAccess(input);
  const controller = new AbortController();
  const signal = AbortSignal.any([input.signal, controller.signal]);
  const system = messages[0];
  const context =
    input.action === 'discuss' && input.sources.length && system?.role === 'system'
      ? [
          {
            role: 'system' as const,
            content:
              system.content +
              '\n' +
              (tools.length
                ? prompt('writing.access', { sources: JSON.stringify(input.sources) })
                : prompt('agent.finish')),
          },
          ...messages.slice(1),
        ]
      : messages;
  const events = streamModel({
    phase: 'writing_' + input.action,
    promptId: 'writing.' + input.action,
    messages: context,
    signal,
    tools,
    toolChoice: tools.length ? 'auto' : 'none',
    maxOutputTokens: outputLimits[input.action],
    localMetricsOnly: true,
  });
  let hasTool = false;
  const buffered: string[] = [];
  try {
    for await (const event of events) {
      signal.throwIfAborted();
      if (event.type === 'toolcall_start') hasTool = true;
      if (event.type !== 'text_delta' || hasTool) continue;
      // 允许查阅时，模型可能先说一句工具前言才返回参数。确认是正式回复后再交付。
      if (tools.length) buffered.push(event.delta);
      else await input.onText(event.delta);
    }
    const result = await events.result();
    await validateWritingAccess(input);
    if (!hasTool) {
      for (const delta of buffered) {
        signal.throwIfAborted();
        await input.onText(delta);
      }
    }
    signal.throwIfAborted();
    if (result.errorMessage || result.stopReason === 'error' || result.stopReason === 'aborted') {
      throw new Error('本次写作请求未能完成，请检查模型配置或稍后重试。');
    }
    if (result.stopReason === 'toolUse' || hasTool) {
      if (!tools.length || result.stopReason !== 'toolUse') throw new Error('本次写作无法执行这个工具。');
      return { calls: result.content.filter((block) => block.type === 'toolCall') };
    }
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    if (!text.trim()) throw new Error('写作伙伴未返回正文。');
    return { text, truncated: result.stopReason === 'length' };
  } finally {
    controller.abort();
  }
}
