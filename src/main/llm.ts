import { ModelEventStream, readSSE } from './stream.ts';
import type { ToolSpec } from './tools.ts';
import type { AssistantMessage, Message, ToolCall, Usage } from './types.ts';

interface ModelRequest {
  messages: Message[];
  tools: ToolSpec[];
  toolChoice: 'auto' | 'none' | { type: 'function'; function: { name: string } };
  signal: AbortSignal;
}

interface DeepSeekChunk {
  error?: unknown;
  choices?: {
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      refusal?: string | null;
      tool_calls?: {
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }[];
    };
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_cache_hit_tokens?: number;
  } | null;
}

/**
 * 将一条应用内部的 message 转成模型接口接收的格式。用户消息可以直接发出。工具结果改用 tool 角色，
 * 并用 tool_call_id 关联它回应的那次调用。助手消息会把文字块连起来，再单独列出工具调用和原始 JSON 参数。
 * @example
 * toProviderMessage({ role: 'user', content: '读书' }); // 原样返回这条用户消息
 * toProviderMessage({ role: 'toolResult', toolCallId: 'call_1', toolName: 'count_text', content: '2', isError: false });
 * // 返回 { role: 'tool', tool_call_id: 'call_1', content: '2' }
 */
function toProviderMessage(message: Message) {
  if (message.role === 'user' || message.role === 'system') return message;
  if (message.role === 'toolResult') {
    return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }

  const text = message.content
    .filter(
      /** 从助手的内容中挑出文字块。例如 { type: 'text', text: '读书' } 返回 true。 */
      (block) => block.type === 'text',
    )
    .map(
      /** 取出每个文字块的实际文字。例如 { type: 'text', text: '读书' } 变成 '读书'。 */
      (block) => block.text,
    )
    .join('');
  const calls = message.content.filter(
    /** 从助手的内容中挑出工具调用块。例如 count_text 调用返回 true，普通文字块返回 false。 */
    (block) => block.type === 'toolCall',
  );
  return {
    role: 'assistant',
    content: text || null,
    ...(calls.length ? { tool_calls: calls.map(
      /**
       * 把每个调用块转成接口的函数调用结构。例如编号为 call_1 的 count_text 调用会保留 id，
       * 并把原来的 '{"text":"书"}' 放进 function.arguments。
       */
      (call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.argumentsJson },
      }),
    ) } : {}),
  };
}

/**
 * 读取主进程里的 DeepSeek 配置，把 request 中的消息、工具定义和工具使用策略发给模型。
 * 策略为 'auto' 时允许模型决定是否调用工具，为 'none' 时要求模型直接生成答复。
 * signal 控制这次网络请求及其响应流。响应成功且类型为 SSE（服务器发送事件）时，返回还未解析的字节流。
 * 配置缺失或无效、连接失败、HTTP 请求失败、响应格式不符时会抛出错误。
 * @example
 * const controller = new AbortController();
 * const request: ModelRequest = {
 *   messages: [{ role: 'user', content: '你好' }],
 *   tools: [], toolChoice: 'none', signal: controller.signal,
 * };
 * const body = await openStream(request, controller.signal); // 需要配置密钥，可把 body 传给 readSSE
 */
async function openStream(request: ModelRequest, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  const model = process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash';
  const baseUrl = process.env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com';
  if (!apiKey) {
    throw new Error('请在项目根目录的 .env 中设置 DEEPSEEK_API_KEY，再重启应用。');
  }

  let endpoint: URL;
  try {
    endpoint = new URL(baseUrl);
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/chat/completions`;
  } catch {
    throw new Error('请检查 .env 中的 DEEPSEEK_BASE_URL。');
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      model,
      messages: request.messages.map(toProviderMessage),
      stream: true,
      stream_options: { include_usage: true },
      thinking: { type: 'disabled' },
      tools: request.tools.map(
        /** 为接口包装每个工具声明。例如 count_text 的声明会成为 type 为 'function'、function 为原声明的对象。 */
        (tool) => ({ type: 'function', function: tool }),
      ),
      tool_choice: request.toolChoice,
    }),
    signal,
  }).catch(
    /** 将 fetch 的拒绝转成可显示的错误。例如域名解析失败时提示检查网络和 API 地址。 */
    () => {
      throw new Error('无法连接模型服务，请检查网络和 API 地址。');
    },
  );

  if (!response.ok) {
    void response.body?.cancel().catch(
      /** 忽略丢弃响应体时的取消错误。例如状态为 401 且取消失败时，仍向用户报告鉴权失败。 */
      () => {},
    );
    if (response.status === 401) {
      throw new Error('DeepSeek API 鉴权失败（HTTP 401）。请检查 .env 中的 DEEPSEEK_API_KEY。');
    }
    throw new Error(`模型服务返回 HTTP ${response.status}。`);
  }
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    void response.body?.cancel().catch(
      /** 忽略丢弃错误格式响应时的取消错误。例如收到 HTML 且取消失败时，仍报告响应缺少 SSE。 */
      () => {},
    );
    throw new Error('模型服务没有返回 SSE 事件流。');
  }
  return response.body;
}

/**
 * 开始一次模型请求并立刻返回事件流。request 提供对话消息、工具声明、工具策略和取消信号。
 * 调用方可以用 for await...of 逐段处理回复，再用 result() 读到完整消息、结束原因和可用的 token 计数。
 * @example
 * const stream = streamModel({
 *   messages: [{ role: 'user', content: '你好' }], tools: [], toolChoice: 'none',
 *   signal: new AbortController().signal,
 * });
 * for await (const event of stream) {
 *   if (event.type === 'text_delta') console.log(event.delta);
 * }
 * const final = await stream.result(); // 也可检查 final.errorMessage 获知失败原因
 */
export function streamModel(request: ModelRequest): ModelEventStream {
  const stream = new ModelEventStream();
  void produceEvents(request, stream);
  return stream;
}

/**
 * 把模型返回的 SSE 数据转换为应用能读的事件，并写入调用方传进来的 stream。
 * 每条文字片段到达后立刻发送。模型分段给出的工具参数按调用索引拼接，最终按索引交付。
 * 收到 [DONE] 且结束原因有效时发送 done，网络、格式等错误则通过 error 事件交付。
 * 一轮请求最多等待 60 秒，也可以通过 request.signal 提前取消。交付最终事件后，函数完成且没有返回值。
 * @example
 * const stream = new ModelEventStream();
 * void produceEvents(request, stream); // request 的格式见 streamModel 的示例
 * const final = await stream.result(); // 收到 done 或 error 后得到最终消息
 */
async function produceEvents(request: ModelRequest, stream: ModelEventStream): Promise<void> {
  const timeout = AbortSignal.timeout(60_000);
  const signal = AbortSignal.any([request.signal, timeout]);
  let text = '';
  let usage: Usage | undefined;
  const calls = new Map<number, ToolCall>();
  /**
   * 把目前累积的 text 包成助手消息的文字内容数组。结束或报错时都可调用，以保留已经生成的文字。
   * @example textBlocks(); // text 为 '你好' 时返回 [{ type: 'text', text: '你好' }]，为空时返回 []
   */
  const textBlocks = (): AssistantMessage['content'] => text ? [{ type: 'text', text }] : [];

  try {
    const body = await openStream(request, signal);
    stream.push({ type: 'start' });
    let finished = false;
    let reason: string | undefined;

    for await (const data of readSSE(body)) {
      if (data === '[DONE]') {
        finished = true;
        break;
      }

      let chunk: DeepSeekChunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        throw new Error('模型事件包含无效的 JSON。');
      }
      if (!chunk || chunk.error) throw new Error('模型服务在生成过程中报告错误。');
      if (chunk.usage) {
        usage = {
          input: chunk.usage.prompt_tokens,
          output: chunk.usage.completion_tokens,
          cacheRead: chunk.usage.prompt_cache_hit_tokens,
        };
      }

      const choice = chunk.choices?.[0];
      const delta = choice?.delta?.content || choice?.delta?.refusal;
      if (typeof delta === 'string' && delta) {
        text += delta;
        stream.push({ type: 'text_delta', delta });
      }

      for (const part of choice?.delta?.tool_calls ?? []) {
        if (!Number.isInteger(part.index) || part.index < 0) {
          throw new Error('模型返回了无效的工具调用索引。');
        }
        let call = calls.get(part.index);
        if (!call) {
          call = { type: 'toolCall', id: '', name: '', argumentsJson: '' };
          calls.set(part.index, call);
          stream.push({ type: 'toolcall_start', index: part.index });
        }
        call.id ||= part.id ?? '';
        call.name ||= part.function?.name ?? '';
        const args = part.function?.arguments;
        if (typeof args === 'string' && args) {
          call.argumentsJson += args;
          stream.push({ type: 'toolcall_delta', index: part.index, delta: args });
        }
      }
      reason = choice?.finish_reason ?? reason;
    }

    if (!finished) throw new Error('模型事件流提前断开，请重试。');
    if (reason !== 'stop' && reason !== 'length' && reason !== 'tool_calls') {
      throw new Error('模型未能完成回复，请重试。');
    }

    const content = textBlocks();
    if (reason === 'tool_calls') {
      if (calls.size === 0) throw new Error('模型没有提供工具调用。');
      const callIds = new Set<string>();
      for (const [index, call] of Array.from(calls).sort(
        /** 比较两条工具调用的索引。例如 left 为 2、right 为 0 时返回 2，排序时将索引 0 放在前面。 */
        ([left], [right]) => left - right,
      )) {
        if (!call.id || !call.name || callIds.has(call.id)) throw new Error('模型返回的工具调用信息不完整。');
        callIds.add(call.id);
        content.push(call);
        stream.push({ type: 'toolcall_end', index, call });
      }
    }
    stream.push({
      type: 'done',
      message: { role: 'assistant', content, usage, stopReason: reason === 'tool_calls' ? 'toolUse' : reason },
    });
  } catch (error) {
    let errorMessage = error instanceof Error ? error.message : '模型流式请求失败。';
    if (timeout.aborted) errorMessage = '模型请求超时，请重试。';
    if (request.signal.aborted) errorMessage = '模型请求已取消。';
    stream.push({
      type: 'error',
      message: {
        role: 'assistant',
        content: textBlocks(),
        usage,
        stopReason: request.signal.aborted ? 'aborted' : 'error',
        errorMessage,
      },
    });
  }
}
