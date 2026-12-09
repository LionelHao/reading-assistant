import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import type { Message } from '../../types.ts';

/** 保留模型给出的参数字串，包括需要回填失败结果的无效 JSON。 */
export function toChatMessage(message: Message): BaseMessage {
  switch (message.role) {
    case 'system':
      return new SystemMessage(message.content);
    case 'user':
      return new HumanMessage(message.content);
    case 'toolResult':
      return new ToolMessage({
        tool_call_id: message.toolCallId,
        name: message.toolName,
        content: message.content,
        status: message.isError ? 'error' : 'success',
      });
    case 'assistant':
      return new AIMessageChunk({
        content: message.content
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join(''),
        tool_call_chunks: message.content
          .filter((block) => block.type === 'toolCall')
          .map((call, index) => ({
            index,
            id: call.id,
            name: call.name,
            args: call.argumentsJson,
            type: 'tool_call_chunk',
          })),
      });
  }
}

export function toProviderMessage(message: BaseMessage) {
  const content = message.text;
  if (ToolMessage.isInstance(message)) return { role: 'tool', tool_call_id: message.tool_call_id, content };
  if (HumanMessage.isInstance(message)) return { role: 'user', content };
  if (SystemMessage.isInstance(message)) return { role: 'system', content };
  if (!AIMessage.isInstance(message)) throw new Error('模型不支持该消息类型。');

  const raw = AIMessageChunk.isInstance(message) ? message.tool_call_chunks : undefined;
  const calls = raw?.length
    ? raw
    : (message.tool_calls ?? []).map((call) => ({
        id: call.id,
        name: call.name,
        args: JSON.stringify(call.args),
      }));
  return {
    role: 'assistant',
    content: content || null,
    ...(calls.length
      ? {
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.args },
          })),
        }
      : {}),
  };
}
