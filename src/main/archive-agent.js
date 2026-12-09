import { streamModel } from './llm.ts';
import { parseToolArguments, proposalTool } from './tools.ts';
import { prompt } from './ai/prompts/index.ts';
import { traceData, traceStep } from './ai/observability/runtime.ts';

export { distillViewpoint } from './ai/graphs/archive.ts';

/** 本轮只允许建议保存。观点生成由批准后的同步队列单独发起。 */
export async function suggestArchive({ title, question, reply }, signal, observeResult, observeExchange) {
  const response = await streamModel({
    phase: 'archive_suggestion',
    promptId: 'archive.suggest',
    messages: [
      { role: 'system', content: prompt('archive.suggest') },
      {
        role: 'user',
        content: JSON.stringify({ title, question: question.slice(0, 1800), reply: reply.slice(0, 3600) }),
      },
    ],
    tools: [proposalTool],
    toolChoice: 'auto',
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    observeExchange,
  }).result();
  observeResult?.(response);
  if (response.stopReason !== 'toolUse') return null;
  const calls = response.content.filter((block) => block.type === 'toolCall');
  const call = calls.find((block) => block.name === proposalTool.name) ?? calls[0];
  if (!call) return null;
  return traceStep(
    call.name === proposalTool.name ? proposalTool.name : 'reading.tool.rejected',
    'tool',
    () => ({ tool_call_id: call.id }),
    async () => {
      const args = parseToolArguments(call, proposalTool);
      traceData(() => ({ inputs: { arguments: args } }));
      return args ? true : null;
    },
    (result) => ({ suggested: result === true, isError: !result }),
  );
}
