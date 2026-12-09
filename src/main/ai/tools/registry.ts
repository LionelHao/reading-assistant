import '../observability/bootstrap.ts';
import { tool } from 'langchain';
import { z } from 'zod';
import { prompt } from '../prompts/index.ts';
import type { ToolCall, ToolResultMessage } from '../../types.ts';

const query = z.string().min(1).max(500);
const term = z.string().min(2).max(60);
const schemas = {
  search_reading_library: z.strictObject({
    query,
    source: z.union([z.literal('shelf'), z.literal('projects'), z.literal('all')]),
    project: z.string().max(70).optional(),
    overview: z.boolean().optional(),
    subjects: z.array(term).max(5).optional(),
    claimTerms: z.array(term).max(6).optional(),
  }),
  search_current_book: z.strictObject({
    queries: z
      .array(
        z.strictObject({
          query,
          sectionHint: z.string().min(1).max(150).optional(),
        }),
      )
      .min(1)
      .max(4),
  }),
  rewrite_book_queries: z.strictObject({
    queries: z.array(z.string().min(1).max(180)).min(1).max(4),
  }),
  offer_archive: z.strictObject({}),
  extract_web_article: z.strictObject({}),
  count_text: z.strictObject({
    text: z.string().min(1).describe(prompt('tools.count_text_field')),
  }),
};

type ToolName = keyof typeof schemas;
export interface ToolSpec<Name extends string = string> {
  name: Name;
  description: string;
  parameters: Record<string, unknown>;
}

// 只把模型所需的声明送上网络。验证器、执行器和宿主权限不进入工具参数。
function define<Name extends ToolName>(name: Name): ToolSpec<Name> {
  const parameters = z.toJSONSchema(schemas[name], { target: 'draft-7' });
  delete parameters.$schema;
  return { name, description: prompt(`tools.${name}`), parameters };
}

export const searchTool = define('search_reading_library');
export const bookSearchTool = define('search_current_book');
export const paraphraseTool = define('rewrite_book_queries');
export const proposalTool = define('offer_archive');
export const extractTool = define('extract_web_article');
export const countTool = define('count_text');

export function parseToolArguments<Name extends ToolName>(
  call: ToolCall,
  spec: ToolSpec<Name>,
): z.output<(typeof schemas)[Name]> | null;
export function parseToolArguments(call: ToolCall, spec: ToolSpec<ToolName>) {
  if (call.name !== spec.name) return null;
  try {
    const parsed = schemas[spec.name].safeParse(JSON.parse(call.argumentsJson));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// 仅试用面板可直接执行这个无副作用的工具。检索和归档由各自工作流限定访问范围。
const countText = tool(({ text }) => JSON.stringify({ characters: Array.from(text).length }), {
  name: countTool.name,
  description: countTool.description,
  schema: schemas.count_text,
});

export const toolSpecs = [countTool];

export function toolLabel(name: string): string {
  return name === countTool.name ? '字符统计' : name;
}

export async function runTool(call: ToolCall, signal?: AbortSignal): Promise<ToolResultMessage> {
  const result = { role: 'toolResult' as const, toolCallId: call.id, toolName: call.name };
  if (call.name !== countTool.name) {
    return { ...result, content: '未注册此工具。', isError: true };
  }
  const args = parseToolArguments(call, countTool);
  if (!args) return { ...result, content: '工具参数不符合 JSON Schema。', isError: true };
  signal?.throwIfAborted();
  const content = await countText.invoke(args, { signal });
  return { ...result, content, isError: false };
}
