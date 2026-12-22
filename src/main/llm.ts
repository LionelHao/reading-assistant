import './ai/observability/bootstrap.ts';
import { startModelMetrics } from './ai/observability/metrics.ts';
import { visibleText } from './ai/models/visible-text.ts';
import { ReadingChatModel } from './ai/models/reading-chat-model.ts';
import { toChatMessage } from './ai/models/messages.ts';
import { ModelEventStream } from './stream.ts';
import type { ToolSpec } from './tools.ts';
import type { AssistantMessage, Message, ObserveModelExchange, ToolCall, Usage } from './types.ts';

export { ReadingChatModel };

export interface ModelRequest {
  messages: Message[];
  tools: ToolSpec[];
  toolChoice: 'auto' | 'none' | { type: 'function'; function: { name: string } };
  signal: AbortSignal;
  observeExchange?: ObserveModelExchange;
  phase?: string;
  promptId?: string;
  maxOutputTokens?: number;
  localMetricsOnly?: boolean;
}

/** 保持业务事件与存储格式稳定。LangChain 的消息和回调不直接进入 IPC。 */
export function streamModel(request: ModelRequest): ModelEventStream {
  const stream = new ModelEventStream();
  void produceEvents(request, stream);
  return stream;
}

async function produceEvents(request: ModelRequest, stream: ModelEventStream): Promise<void> {
  const { signal, phase, promptId, observeExchange } = request;
  const metrics = startModelMetrics({ phase, promptId }, request.localMetricsOnly);
  let text = '';
  let usage: Usage | undefined;
  let reason: unknown;
  const filter = promptId === 'agent.answer' || promptId === 'agent.shared' || promptId === 'writing.discuss'
    ? visibleText() : undefined;
  function emit(delta: string) {
    if (!delta) return;
    if (!text) metrics.firstText();
    text += delta;
    stream.push({ type: 'text_delta', delta });
  }
  const calls = new Map<number, ToolCall>();
  const textBlocks = (): AssistantMessage['content'] => (text ? [{ type: 'text', text }] : []);
  let message: AssistantMessage;
  try {
    signal.throwIfAborted();
    const model = new ReadingChatModel().bindTools(
      request.tools.map((spec) => ({ type: 'function', function: spec })),
      { tool_choice: request.toolChoice },
    );
    const chunks = await model.stream(request.messages.map(toChatMessage), {
      signal,
      maxOutputTokens: request.maxOutputTokens,
      observeExchange: metrics.observe(observeExchange),
      onRequest: metrics.onRequest,
      onOpen: () => stream.push({ type: 'start' }),
    });
    for await (const chunk of chunks) {
      emit(filter ? filter(chunk.text) : chunk.text);
      // LangChain 同时提供解析后的 tool_calls。只从原始分片取参，避免容错解析修复了无效 JSON。
      for (const part of chunk.tool_call_chunks ?? []) {
        const index = part.index;
        if (index === undefined) throw new Error('模型返回了无效的工具调用索引。');
        let call = calls.get(index);
        if (!call) {
          call = { type: 'toolCall', id: '', name: '', argumentsJson: '' };
          calls.set(index, call);
          stream.push({ type: 'toolcall_start', index });
        }
        call.id ||= part.id ?? '';
        call.name ||= part.name ?? '';
        if (part.args) {
          call.argumentsJson += part.args;
          stream.push({ type: 'toolcall_delta', index, delta: part.args });
        }
      }
      if (chunk.usage_metadata) {
        const stats = chunk.usage_metadata;
        usage = {
          input: stats.input_tokens,
          output: stats.output_tokens,
          cacheRead: stats.input_token_details?.cache_read,
        };
      }
      reason = chunk.response_metadata.finish_reason ?? reason;
    }
    signal.throwIfAborted();
    if (reason !== 'stop' && reason !== 'length' && reason !== 'tool_calls') {
      throw new Error('模型未能完成回复，请重试。');
    }
    if (filter) emit(filter('', true));
    const content = textBlocks();
    if (reason === 'tool_calls') {
      for (const [index, call] of [...calls].sort(([a], [b]) => a - b)) {
        content.push(call);
        stream.push({ type: 'toolcall_end', index, call });
      }
    }
    message = { role: 'assistant', content, usage, stopReason: reason === 'tool_calls' ? 'toolUse' : reason };
  } catch (error) {
    message = {
      role: 'assistant',
      content: textBlocks(),
      usage,
      stopReason: signal.aborted ? 'aborted' : 'error',
      errorMessage: signal.aborted
        ? '模型请求已取消。'
        : error instanceof Error
          ? error.message
          : '模型流式请求失败。',
    };
  }
  metrics.end(message);
  stream.push({ type: message.errorMessage ? 'error' : 'done', message });
}
