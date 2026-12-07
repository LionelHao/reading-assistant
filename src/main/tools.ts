import { Type, type Static, type TSchema } from 'typebox';
import { Compile } from 'typebox/compile';
import type { ToolCall, ToolResultMessage } from './types.ts';

export interface ToolSpec {
  name: string;
  description: string;
  parameters: TSchema;
}

interface ToolDefinition<Schema extends TSchema> extends ToolSpec {
  label: string;
  parameters: Schema;
  execute: (args: Static<Schema>) => string;
}

/**
 * 根据一份工具定义，生成发给模型的 spec、显示给用户的 label 和应用在本机使用的 run 方法。
 * parameters 是一份 JSON Schema，用来声明参数应该包含哪些字段及其类型。
 * 创建工具时先准备校验器。之后每次调用 run 都先检查参数，再交给 execute 处理。
 * @example
 * const example = defineTool({
 *   name: 'echo', label: '复述', description: '返回传入文字',
 *   parameters: Type.Object({ text: Type.String() }),
 *   execute: ({ text }) => text,
 * });
 * example.run({ text: '你好' }); // 返回 '你好'
 */
function defineTool<Schema extends TSchema>(definition: ToolDefinition<Schema>) {
  const { name, label, description, parameters, execute } = definition;
  const validator = Compile(parameters);
  return {
    spec: { name, description, parameters },
    label,
    /**
     * 验证收到的 args 是否符合当前工具的参数规则。规则满足时返回 execute 生成的字符串，
     * 参数不合格时抛出错误，由 runTool 转成工具失败结果。
     * @example tools[0].run({ text: '书📚。' }); // 返回字符串 '{"characters":3}'，传入 { text: 123 } 会报错
     */
    run(args: unknown): string {
      if (!validator.Check(args)) {
        throw new Error('工具参数不符合 JSON Schema。');
      }
      return execute(args);
    },
  };
}

const tools = [
  defineTool({
    name: 'count_text',
    label: '字符统计',
    description: '统计传入原文的 Unicode 码点数，包含空格、标点和换行。请原样传入要统计的全文。',
    parameters: Type.Object({
      text: Type.String({ description: '要统计的原文。', minLength: 1 }),
    }, { additionalProperties: false }),
    /**
     * 统计已经校验通过的原文 text，把计数写成 JSON 字符串。Unicode 用数字给文字和符号编号，
     * 每个编号称为码点。Array.from 按码点拆分字符串，因此 📚 计 1 个，空格、换行和标点也参与计数。
     * 由多个码点组合的表情会按组成它的码点分别计数。
     * @example tools[0].run({ text: '书 📚\n' }); // 书、空格、📚 和换行各计 1 个，返回 '{"characters":4}'
     */
    execute: ({ text }) => JSON.stringify({ characters: Array.from(text).length }),
  }),
];

export const toolSpecs = tools.map(
  /** 从每个注册项中取出模型需要的声明。例如字符统计工具的 spec.name 是 'count_text'。 */
  (tool) => tool.spec,
);

/**
 * 把模型使用的工具名 name 转为页面展示名。工具名未注册时，直接返回原来的 name。
 * @example toolLabel('count_text'); // 返回 '字符统计'，toolLabel('unknown') 则返回 'unknown'
 */
export function toolLabel(name: string): string {
  return tools.find(
    /** 比较注册项的工具名和要查的 name。例如查 'count_text' 时，字符统计工具这一项返回 true。 */
    (tool) => tool.spec.name === name,
  )?.label ?? name;
}

/**
 * 执行模型指定的本地工具。call 包含调用编号 id、工具名 name 和 JSON 格式的参数字符串 argumentsJson。
 * 找到工具后，把参数解析成 JavaScript 值，交给工具的 run 校验并执行。返回的结果携带原调用编号，
 * 让模型知道结果对应哪次调用。工具不存在、参数无法解析或执行失败时，content 是错误说明，isError 为 true。
 * @example
 * const result = runTool({ type: 'toolCall', id: 'call_1', name: 'count_text', argumentsJson: '{"text":"读书。"}' });
 * // result.content 是 '{"characters":3}'，result.toolCallId 是 'call_1'，result.isError 是 false。
 */
export function runTool(call: ToolCall): ToolResultMessage {
  const result = { role: 'toolResult' as const, toolCallId: call.id, toolName: call.name };

  try {
    const tool = tools.find(
      /** 判断候选工具是否对应模型的调用。例如 call.name 是 'count_text' 时，只匹配同名工具。 */
      (candidate) => candidate.spec.name === call.name,
    );
    if (!tool) throw new Error('未注册此工具。');

    let args: unknown;
    try {
      args = JSON.parse(call.argumentsJson);
    } catch {
      throw new Error('工具参数不是有效的 JSON。');
    }
    return { ...result, content: tool.run(args), isError: false };
  } catch (error) {
    return { ...result, content: (error as Error).message, isError: true };
  }
}
