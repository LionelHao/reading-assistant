import '../observability/bootstrap.ts';
import {
  BaseChatModel,
  type BaseChatModelCallOptions,
  type BindToolsInput,
} from '@langchain/core/language_models/chat_models';
import type { ToolDefinition } from '@langchain/core/language_models/base';
import {
  AIMessageChunk,
  type BaseMessage,
  type ToolCallChunk,
  type UsageMetadata,
} from '@langchain/core/messages';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import { ChatGenerationChunk, type ChatResult } from '@langchain/core/outputs';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { z } from 'zod';
import { modelConfiguration } from '../../model-settings.ts';
import { readSSE } from '../../stream.ts';
import type { ModelExchange, ObserveModelExchange, StopReason } from '../../types.ts';
import { toProviderMessage } from './messages.ts';

interface ChatOptions extends BaseChatModelCallOptions {
  maxOutputTokens?: number;
  tools?: ToolDefinition[];
  onOpen?: () => void;
  onRequest?: (body: string) => void;
  observeExchange?: ObserveModelExchange;
}

// 本地完整记录由调用方单独开启。推理和拒答原文不能作为图事件或模型元数据输出。
const eventSchema = z.object({
  error: z.unknown().optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        delta: z
          .object({
            content: z.string().nullish(),
            refusal: z.string().nullish(),
            reasoning_content: z.string().nullish(),
            tool_calls: z
              .array(
                z.object({
                  index: z.int().nonnegative(),
                  id: z.string().nullish(),
                  function: z
                    .object({ name: z.string().nullish(), arguments: z.string().nullish() })
                    .nullish(),
                }),
              )
              .nullish(),
          })
          .nullish(),
      }),
    )
    .nullish(),
  usage: z
    .object({
      prompt_tokens: z.int().nonnegative(),
      completion_tokens: z.int().nonnegative(),
      prompt_cache_hit_tokens: z.int().nonnegative().nullish(),
    })
    .nullish(),
});

function parseEvent(data: string) {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new Error('模型事件包含无效的 JSON。');
  }
  const parsed = eventSchema.safeParse(value);
  if (!parsed.success || parsed.data.error) throw new Error('模型服务在生成过程中报告错误。');
  return parsed.data;
}

async function openStream(baseUrl: string, apiKey: string, body: string, signal: AbortSignal) {
  let endpoint: URL;
  try {
    endpoint = new URL(baseUrl);
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/chat/completions`;
  } catch {
    throw new Error('请在「设置」中检查模型服务地址。');
  }
  signal.throwIfAborted();
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal,
    body,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
  }).catch(() => {
    throw new Error('无法连接模型服务，请检查网络和 API 地址。');
  });
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get('content-type')?.includes('text/event-stream')
  ) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 401) throw new Error('模型服务鉴权失败（HTTP 401）。请检查设置中的密钥。');
    if (!response.ok) throw new Error(`模型服务返回 HTTP ${response.status}。`);
    throw new Error('模型服务没有返回 SSE 事件流。');
  }
  return response.body;
}

function toolChoice(value: ChatOptions['tool_choice'], hasTools: boolean) {
  if (!value) return hasTools ? 'auto' : 'none';
  if (value === 'any') return 'required';
  if (typeof value !== 'string' || ['auto', 'none', 'required'].includes(value)) return value;
  return { type: 'function', function: { name: value } };
}

/** 用标准 LangChain 消息访问当前设备的 Chat Completions 服务。配置在每次请求时读取。 */
export class ReadingChatModel extends BaseChatModel<ChatOptions> {
  constructor() {
    super({ maxRetries: 0, outputVersion: 'v0' });
  }

  _llmType() {
    return 'reading-chat-completions';
  }

  bindTools(tools: BindToolsInput[], options: Partial<ChatOptions> = {}) {
    return this.withConfig({ ...options, tools: tools.map((tool) => convertToOpenAITool(tool)) });
  }

  async _generate(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
    manager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    let result: ChatGenerationChunk | undefined;
    for await (const chunk of this._streamResponseChunks(messages, options, manager)) {
      result = result ? result.concat(chunk) : chunk;
    }
    if (!result) throw new Error('模型未返回结果。');
    return { generations: [result] };
  }

  async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
    manager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const { apiKey, model, baseUrl } = modelConfiguration();
    if (!apiKey) throw new Error('请在「设置」中检查模型配置。');
    const timeout = AbortSignal.timeout(60_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const tools = options.tools ?? [];
    const requestBody = JSON.stringify({
      model,
      messages: messages.map(toProviderMessage),
      stream: true,
      stream_options: { include_usage: true },
      thinking: { type: 'disabled' },
      tools,
      tool_choice: toolChoice(options.tool_choice, tools.length > 0),
      ...(options.maxOutputTokens && { max_tokens: options.maxOutputTokens }),
      ...(options.stop?.length && { stop: options.stop }),
    });
    options.onRequest?.(requestBody);
    const capture = options.observeExchange;
    const calls = new Map<number, ModelExchange['response']['tools'][number]>();
    let responseText = '',
      refusal = '',
      reasoning = '';
    let reason: string | undefined;
    let stopReason: StopReason = 'error';
    let usage: UsageMetadata | undefined;
    try {
      const body = await openStream(baseUrl, apiKey, requestBody, signal);
      options.onOpen?.();
      let finished = false;
      for await (const data of readSSE(body)) {
        signal.throwIfAborted();
        if (data === '[DONE]') {
          finished = true;
          break;
        }
        const event = parseEvent(data);
        const choice = event.choices?.[0];
        const delta = choice?.delta;
        reason = choice?.finish_reason ?? reason;
        if (event.usage) {
          const {
            prompt_tokens: input,
            completion_tokens: output,
            prompt_cache_hit_tokens: cacheRead,
          } = event.usage;
          usage = {
            input_tokens: input,
            output_tokens: output,
            total_tokens: input + output,
            ...(cacheRead != null && { input_token_details: { cache_read: cacheRead } }),
          };
        }
        if (!delta) continue;
        if (capture) {
          responseText += delta.content ?? '';
          refusal += delta.refusal ?? '';
          reasoning += delta.reasoning_content ?? '';
        }
        const text = delta.content || delta.refusal || '';
        const parts: ToolCallChunk[] = [];
        for (const part of delta.tool_calls ?? []) {
          const { index } = part;
          const call = calls.get(index) ?? { index, id: '', name: '', argumentsJson: '' };
          const id = part.id || undefined;
          const name = part.function?.name || undefined;
          if ((id && call.id && id !== call.id) || (name && call.name && name !== call.name)) {
            throw new Error('模型返回了不一致的工具调用信息。');
          }
          const args = part.function?.arguments ?? '';
          parts.push({
            type: 'tool_call_chunk',
            index,
            args,
            id: call.id ? undefined : id,
            name: call.name ? undefined : name,
          });
          call.id ||= id ?? '';
          call.name ||= name ?? '';
          if (capture) call.argumentsJson += args;
          calls.set(index, call);
        }
        if (!text && !parts.length) continue;
        const chunk = new ChatGenerationChunk({
          text,
          message: new AIMessageChunk({ content: text, ...(parts.length && { tool_call_chunks: parts }) }),
        });
        yield chunk;
        await manager?.handleLLMNewToken(text, undefined, undefined, undefined, undefined, { chunk });
      }
      if (!finished) throw new Error('模型事件流提前断开，请重试。');
      if (reason !== 'stop' && reason !== 'length' && reason !== 'tool_calls') {
        throw new Error('模型未能完成回复，请重试。');
      }
      if (reason === 'tool_calls') {
        if (!calls.size) throw new Error('模型没有提供工具调用。');
        const ids = new Set<string>();
        for (const call of calls.values()) {
          if (!call.id || !call.name || ids.has(call.id)) throw new Error('模型返回的工具调用信息不完整。');
          ids.add(call.id);
        }
      }
      stopReason = reason === 'tool_calls' ? 'toolUse' : reason;
      yield new ChatGenerationChunk({
        text: '',
        message: new AIMessageChunk({
          content: '',
          response_metadata: { finish_reason: reason },
          usage_metadata: usage,
        }),
      });
    } catch (error) {
      if (options.signal?.aborted) stopReason = 'aborted';
      if (timeout.aborted && stopReason !== 'aborted') throw new Error('模型请求超时，请重试。');
      throw error;
    } finally {
      if (capture) {
        try {
          capture({
            requestBody,
            response: {
              text: responseText,
              ...(refusal && { refusal }),
              ...(reasoning && { reasoning }),
              stopReason,
              tools: [...calls.values()].sort((a, b) => a.index - b.index),
            },
          });
        } catch {
          // 调试记录失败不能改变模型执行结果。
        }
      }
    }
  }
}
