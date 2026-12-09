import type { AssistantMessage, ModelExchange } from '../../types.ts';
import { recordData, type currentStep } from './runtime.ts';

type Step = ReturnType<typeof currentStep>;

/** Project only fields serialized for the provider. No URL, request object or headers. */
export function captureRequest(step: Step, body: string) {
  recordData(step, () => {
    const { model, messages, tools, tool_choice, stream, stream_options, thinking, stop } = JSON.parse(body);
    return {
      inputs: {
        model,
        messages,
        tools,
        tool_choice,
        stream,
        stream_options,
        thinking,
        ...(stop && { stop }),
      },
    };
  });
}

/** Keep the provider's tool arguments verbatim, even when validation failed. */
export function captureCompletion(
  step: Step,
  message: AssistantMessage,
  response?: ModelExchange['response'],
) {
  recordData(step, () => {
    const content =
      response?.text ??
      message.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('');
    const tools = response?.tools ?? message.content.filter((b) => b.type === 'toolCall');
    const assistant = {
      role: 'assistant',
      content,
      ...(response?.refusal && { refusal: response.refusal }),
      ...(response?.reasoning && { reasoning_content: response.reasoning }),
      ...(tools.length && {
        tool_calls: tools.map(({ id, name, argumentsJson }) => ({
          type: 'function',
          id,
          function: { name, arguments: argumentsJson },
        })),
      }),
    };
    const stop = message.stopReason;
    return {
      outputs: {
        choices: [{ index: 0, message: assistant, finish_reason: stop === 'toolUse' ? 'tool_calls' : stop }],
      },
    };
  });
}
