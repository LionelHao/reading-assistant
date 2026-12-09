import { prompt } from './ai/prompts/index.ts';
import { streamModel } from './llm.ts';
import { countTool, parseToolArguments, runTool, toolLabel, toolSpecs } from './tools.ts';
import { traceStep } from './ai/observability/runtime.ts';
import type { Message, ReadingUpdate } from './types.ts';

/**
 * 处理用户提交的一条提示词。先把模型逐段生成的文字交给 onUpdate，再按需执行一轮本地工具，
 * 把工具结果交回模型生成最终回复。onUpdate 是调用方传进来的函数，每收到一段文字或一条工具进度就调用它。
 * signal 来自 AbortController（取消控制器）。主窗口关闭时可以用它取消正在进行的请求。
 * 提示词必须是至少含一个非空白字符的字符串。等待返回值可拿到完整文字 text、是否达到长度上限
 * truncated，以及服务提供时的用量 usage。用量按 token（模型处理文字的单位）计算。
 * 提示词无效、模型请求失败或回复没有可显示的文字时，等待返回值会抛出错误。
 * @example
 * const controller = new AbortController();
 * const reply = await runReadingRequest('请解释什么是主题阅读。', console.log, controller.signal);
 * console.log(reply.text); // console.log 会先收到进度，最后这里打印完整回复
 */
export async function runReadingRequest(
  prompt: unknown,
  onUpdate: (update: ReadingUpdate) => void,
  signal: AbortSignal,
) {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('请输入提示词。');
  }

  const input = prompt.trim();
  return traceStep(
    'reading.trial',
    'chain',
    () => ({ prompt: input }),
    () => executeTrial(input, onUpdate, signal),
    ({ text, truncated, usage }) => ({ text, truncated, usage }),
  );
}

async function executeTrial(input: string, onUpdate: (update: ReadingUpdate) => void, signal: AbortSignal) {
  // 只在本轮开始时加入一次。后续工具消息追加到同一段对话。
  const promptId = 'model.trial_system';
  const messages: Message[] = [
    { role: 'system', content: prompt(promptId) },
    { role: 'user', content: input },
  ];
  let text = '';

  /**
   * 在本次提交中发起一轮模型请求，使用当前已累积的 messages。收到文字片段时，既追加到 text，
   * 也立即通知页面。如果前一轮已有文字，就在本轮第一段文字前插入两个换行。
   * 返回该轮的助手消息，其中包含结束原因。如果模型流提供了错误信息，函数会抛出错误。
   * @example
   * const first = await complete('auto'); // 第一轮允许模型自行决定是否调用工具
   * // 如果 first 请求了工具，先把助手消息和工具结果加进 messages，再 await complete('none')。
   */
  async function complete(toolChoice: 'auto' | 'none') {
    const stream = streamModel({
      messages,
      tools: toolSpecs,
      toolChoice,
      signal,
      phase: 'model_trial',
      promptId,
    });
    let firstDelta = true;
    for await (const event of stream) {
      if (event.type !== 'text_delta') continue;
      const delta = firstDelta && text ? `\n\n${event.delta}` : event.delta;
      firstDelta = false;
      text += delta;
      onUpdate({ type: 'text_delta', delta });
    }
    const result = await stream.result();
    if (result.stopReason === 'aborted') throw new DOMException(result.errorMessage, 'AbortError');
    if (result.errorMessage) throw new Error(result.errorMessage);
    return result;
  }

  const first = await complete('auto');
  let final = first;
  if (first.stopReason === 'toolUse') {
    messages.push(first);
    for (const call of first.content.filter(
      /** 逐块筛选助手消息中的工具调用。例如文字块返回 false，count_text 调用块返回 true。 */
      (block) => block.type === 'toolCall',
    )) {
      signal.throwIfAborted();
      const label = toolLabel(call.name);
      onUpdate({ type: 'tool_start', label });
      const result = await traceStep(
        call.name === countTool.name ? countTool.name : 'reading.tool.rejected',
        'tool',
        () => ({ tool_call_id: call.id, arguments: parseToolArguments(call, countTool) }),
        () => runTool(call, signal),
        ({ content, isError }) => ({ content, isError }),
      );
      messages.push(result);
      onUpdate({ type: 'tool_result', label, content: result.content, isError: result.isError });
    }
    final = await complete('none');
    if (final.stopReason === 'toolUse') throw new Error('模型在工具回填后再次请求调用工具。');
  }

  if (!text.trim()) throw new Error('模型没有返回可显示的文本。');
  const usage =
    first.usage && final.usage
      ? {
          input: first.usage.input + (first === final ? 0 : final.usage.input),
          output: first.usage.output + (first === final ? 0 : final.usage.output),
        }
      : undefined;
  return { text, truncated: final.stopReason === 'length', usage };
}
