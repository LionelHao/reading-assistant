import '../observability/bootstrap.ts';
import { END, START, StateGraph, StateSchema } from '@langchain/langgraph';
import { z } from 'zod';
import type { WritingRun } from '../../domain/writing.ts';
import type { ToolCall } from '../../types.ts';
import {
  validateWritingAccess,
  writingCompletion,
  writingMessages,
  type WritingResult,
} from '../chains/writing.ts';
import { parseToolArguments, writingSearchTool } from '../tools/registry.ts';

const maxRounds = 3;
const maxCallsPerRound = 6;
const route = new StateSchema({ next: z.enum(['search', 'done']) });

export async function runWriting(input: WritingRun): Promise<WritingResult> {
  const messages = writingMessages(input);
  // 起稿和改写只能使用宿主已按本篇入稿授权筛出的上下文。
  if (input.action !== 'discuss' || !input.sources.length) {
    const result = await writingCompletion(input, messages, []);
    if ('calls' in result) throw new Error('本次写作不允许查阅资料。');
    return result;
  }

  // 私稿和查阅结果只在本次调用的闭包里，图状态只记录下一步。
  const allowed = new Set(input.sources);
  const tool = writingSearchTool(input.sources);
  let rounds = 0;
  let calls: ToolCall[] = [];
  let final: WritingResult | undefined;
  const searched = new Map<string, string>();

  async function search() {
    if (++rounds > maxRounds || !calls.length || calls.length > maxCallsPerRound) {
      throw new Error('本轮写作查阅已达上限。');
    }
    // 先核完整批请求，任何越权调用都不能触发这一批查阅。
    const ids = new Set<string>();
    const lookups = calls.map((call) => {
      const args = parseToolArguments(call, tool);
      if (!call.id || ids.has(call.id)) throw new Error('本次写作无法执行这个工具，调用编号无效或重复。');
      if (call.name !== tool.name) throw new Error('本轮写作查阅超出授权范围，工具不可用。');
      if (!args) throw new Error('本次写作无法执行这个工具，参数无效，请检查来源和查询字段。');
      if (!allowed.has(args.source)) throw new Error('本轮写作查阅超出授权范围，未授权该来源。');
      ids.add(call.id);
      return { id: call.id, ...args };
    });
    messages.push({ role: 'assistant', content: calls, stopReason: 'toolUse' });
    for (const { id, source, query } of lookups) {
      await validateWritingAccess(input);
      const key = JSON.stringify([source, query]);
      // Repeating a query must not multiply the amount of private text in context.
      const duplicateOf = searched.get(key);
      let content;
      if (duplicateOf) content = JSON.stringify({ duplicateOf });
      else {
        const matches = await input.search(source, query);
        await validateWritingAccess(input);
        content = JSON.stringify(matches.map(({ title, text }) => ({ title, text })));
        searched.set(key, id);
      }
      messages.push({ role: 'toolResult', toolCallId: id, toolName: tool.name, content, isError: false });
    }
  }

  const graph = new StateGraph(route)
    .addNode('respond', async () => {
      const result = await writingCompletion(input, messages, rounds < maxRounds ? [tool] : []);
      if ('calls' in result) {
        calls = result.calls;
        return { next: 'search' as const };
      }
      final = result;
      return { next: 'done' as const };
    })
    .addNode('search', async () => {
      await search();
      return {};
    })
    .addEdge(START, 'respond')
    .addConditionalEdges('respond', (s) => s.next, { search: 'search', done: END })
    .addEdge('search', 'respond')
    .compile({ name: 'writing.discuss' });
  await graph.invoke({ next: 'done' }, { recursionLimit: maxRounds * 2 + 2 });
  input.signal.throwIfAborted();
  if (!final) throw new Error('写作伙伴未完成讨论。');
  return final;
}
