import '../observability/bootstrap.ts';
import { tool } from 'langchain';
import { z } from 'zod';
import { traceStep } from '../observability/runtime.ts';
import { prompt } from '../prompts/index.ts';
import { writingSources, type WritingSource } from '../../domain/writing.ts';
import type { ToolCall, ToolResultMessage } from '../../types.ts';

const query = z.string().min(1).max(500);
const term = z.string().min(2).max(60);
const originalText = z.string().min(1).describe(prompt('tools.count_text_field'));
const schemas = {
  writing_search: z.strictObject({
    source: z.enum(writingSources),
    query: query.trim().min(1),
  }),
  search: z.strictObject({
    source: z.enum(['current', 'shelf', 'work', 'daily', 'viewpoints', 'inbox', 'discussions']),
    query: query.trim().min(1),
  }),
  list: z.strictObject({
    source: z.enum(['current', 'shelf', 'work', 'vault']),
    query: z.string().trim().max(500).optional(),
    ref: z
      .string()
      .regex(/^f[a-f0-9]{16}$/)
      .optional(),
    offset: z.int().min(0).max(1_000_000).optional(),
  }),
  read: z.strictObject({
    ref: z.string().regex(/^(?:r[1-9]\d{0,4}|d[a-f0-9]{16})$/),
    query: query.trim().min(1),
  }),
  recall: z.strictObject({ round: z.number().int().positive() }),
  webSearch: z.strictObject({ query: z.string().trim().min(1).max(128) }),
  search_reading_library: z.strictObject({
    query,
    source: z.union([z.literal('shelf'), z.literal('projects'), z.literal('all')]),
    project: z.string().max(70).optional(),
    overview: z.boolean().optional(),
    subjects: z.array(term).max(5).optional(),
    claimTerms: z.array(term).max(6).optional(),
  }),
  search_public_web: z.strictObject({
    query: z
      .string()
      .trim()
      .min(1)
      .refine((value) => Array.from(value).length <= 128),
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
  count_text: z.strictObject({ text: originalText }),
  count_occurrences: z.strictObject({
    text: originalText,
    term: z.string().min(1).describe(prompt('tools.count_occurrences_term')),
  }),
};

type ToolName = keyof typeof schemas;
export interface ToolSpec<Name extends string = string> {
  name: Name;
  description: string;
  parameters: Record<string, unknown>;
}

// 只把模型所需的声明送上网络。验证器、执行器和宿主权限不进入工具参数。
function define<Name extends ToolName>(name: Name, schema: z.ZodType = schemas[name]): ToolSpec<Name> {
  const parameters = z.toJSONSchema(schema, { target: 'draft-7' });
  delete parameters.$schema;
  return {
    name,
    description: prompt(name === 'webSearch' ? 'tools.web_search' : `tools.${name}`),
    parameters,
  };
}

// 写作读取权限与阅读偏好分开。只向模型声明本次允许的来源，执行前仍需核对。
export function writingSearchTool(sources: readonly WritingSource[]) {
  return define('writing_search', schemas.writing_search.extend({ source: z.enum([...new Set(sources)]) }));
}

type SearchSource = z.infer<typeof schemas.search>['source'];
export function readingSearchTool(sources: SearchSource[]) {
  return define('search', schemas.search.extend({ source: z.enum(sources) }));
}

export type ListSource = z.infer<typeof schemas.list>['source'];
export function readingListTool(sources: ListSource[], foldersOnly: boolean) {
  const schema = schemas.list.extend({ source: z.enum(sources) });
  if (!sources.includes('vault')) return define('list', schema.omit({ ref: true, offset: true }));
  return define('list', foldersOnly ? schema.omit({ ref: true }) : schema);
}

export const agentTools = {
  search: define('search'),
  list: define('list'),
  read: define('read'),
  recall: define('recall'),
  webSearch: define('webSearch'),
};
export const searchTool = define('search_reading_library');
// Host-directed capability. It is never advertised to the generation model or the model trial.
export const publicWebTool = {
  ...define('search_public_web'),
  parse(input: unknown) {
    return schemas.search_public_web.safeParse(input);
  },
};
export const bookSearchTool = define('search_current_book');
export const paraphraseTool = define('rewrite_book_queries');
export const proposalTool = define('offer_archive');
export const extractTool = define('extract_web_article');
export const countTool = define('count_text');
export const occurrenceTool = define('count_occurrences');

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

// 将同一份 schema 用于模型声明、参数校验和 LangChain 执行。
const countText = tool(({ text }) => JSON.stringify({ characters: Array.from(text).length }), {
  name: countTool.name,
  description: countTool.description,
  schema: schemas.count_text,
});

const countOccurrences = tool(
  ({ text, term }) => {
    let occurrences = 0;
    // term 非空。每次跳过整个匹配段，因此 "aaaa" 中的 "aa" 计两次。
    for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + term.length)) {
      occurrences++;
    }
    return JSON.stringify({ occurrences });
  },
  { name: occurrenceTool.name, description: occurrenceTool.description, schema: schemas.count_occurrences },
);

function trialTool<Name extends ToolName>(
  spec: ToolSpec<Name>,
  label: string,
  execute: (args: z.output<(typeof schemas)[Name]>, signal?: AbortSignal) => Promise<string>,
) {
  return {
    spec,
    label,
    prepare(call: ToolCall) {
      const args = parseToolArguments(call, spec);
      return args && { args, invoke: (signal?: AbortSignal) => execute(args, signal) };
    },
  };
}

// 这份名单同时决定模型能看到什么、宿主能执行什么。检索和归档仍由各自的工作流授权。
const trialTools = [
  trialTool(countTool, '字符统计', (args, signal) => countText.invoke(args, { signal })),
  trialTool(occurrenceTool, '词语计数', (args, signal) => countOccurrences.invoke(args, { signal })),
];
export const toolSpecs = trialTools.map(({ spec }) => spec);

function lookup(name: string) {
  return trialTools.find(({ spec }) => spec.name === name);
}

export function toolLabel(name: string): string {
  return lookup(name)?.label ?? '未注册的工具';
}

export async function runTool(call: ToolCall, signal?: AbortSignal): Promise<ToolResultMessage> {
  const entry = lookup(call.name);
  const prepared = entry?.prepare(call);
  const result = { role: 'toolResult' as const, toolCallId: call.id, toolName: call.name };
  return traceStep(
    entry?.spec.name ?? 'reading.tool.rejected',
    'tool',
    () => ({ tool_call_id: call.id, arguments: prepared?.args ?? null }),
    async () => {
      if (!entry) return { ...result, content: '未注册此工具。', isError: true };
      if (!prepared) return { ...result, content: '工具参数不符合 JSON Schema。', isError: true };
      signal?.throwIfAborted();
      const content = await prepared.invoke(signal);
      return { ...result, content, isError: false };
    },
    ({ content, isError }) => ({ content, isError }),
  );
}
