import { streamModel } from '../llm.ts';
import { prompt } from '../ai/prompts/index.ts';

export async function testConnection(configuration: {
  configured: boolean;
  error?: string | null;
  model: string;
}) {
  if (!configuration.configured) throw new Error(configuration.error || '请先保存模型配置。');
  const result = await streamModel({
    messages: [{ role: 'user', content: prompt('model.test') }],
    promptId: 'model.test',
    phase: 'model_test',
    tools: [],
    toolChoice: 'none',
    signal: AbortSignal.timeout(15_000),
  }).result();
  if (result.stopReason === 'aborted') throw new Error('模型连接测试超时，请重试。');
  if (result.errorMessage) throw new Error(result.errorMessage);
  if (!result.content.some((part) => part.type === 'text' && part.text.trim())) {
    throw new Error('模型没有返回文字，请检查服务地址和模型名称。');
  }
  return { model: configuration.model };
}
