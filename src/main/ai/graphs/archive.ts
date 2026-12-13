import '../observability/bootstrap.ts';
import { END, START, StateGraph, StateSchema } from '@langchain/langgraph';
import { z } from 'zod';
import { streamModel } from '../../llm.ts';
import { prompt } from '../prompts/index.ts';
import { traceStep } from '../observability/runtime.ts';

const identifier = z.string().min(1);
const approval = z.object({
  sessionId: identifier,
  document: identifier,
  through: identifier,
  approvedAt: z.iso.datetime({ offset: true }),
  anchor: z.object({
    scope: z.string().optional(),
    text: z.string(),
    page: z.number().nullish(),
    scroll: z.number().optional(),
    start: z.number().optional(),
    end: z.number().optional(),
    sourceStart: z.number().optional(),
    sourcePrefix: z.string().optional(),
    sourceSuffix: z.string().optional(),
    highlighted: z.boolean().optional(),
    pilotCitation: z.boolean().optional(),
  }),
  turns: z
    .array(
      z.object({
        id: identifier,
        action: z.enum(['invite', 'web', 'recall']).optional(),
        question: z.string(),
        reply: z.string(),
        sources: z.array(
          z.object({
            title: z.string().optional(),
            path: z.string().optional(),
            locator: z.string().optional(),
            page: z.number().nullish(),
          }),
        ),
      }),
    )
    .min(1),
});
const viewpoint = z.object({ title: z.string().trim().min(1), markdown: z.string().trim().min(1) });

function authorizedInput(snapshot: unknown) {
  const validated = approval.safeParse(snapshot);
  if (!validated.success) throw new Error('缺少有效的归档授权快照。');
  const { anchor, turns, through } = validated.data;
  if (turns.findIndex((turn) => turn.id === through) !== turns.length - 1) {
    throw new Error('归档快照与授权范围不符。');
  }
  return JSON.stringify({
    anchor,
    turns: turns.map(({ question, reply, sources, action }) => ({
      question,
      reply,
      evidence: sources,
      action,
    })),
  });
}

async function generate(id: 'archive.segment' | 'archive.distill', input: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await streamModel({
    phase: id === 'archive.segment' ? 'archive_segment' : 'archive_distill',
    promptId: id,
    signal,
    messages: [
      { role: 'system', content: prompt(id) },
      { role: 'user', content: input },
    ],
    tools: [],
    toolChoice: 'none',
  }).result();
  signal.throwIfAborted();
  if (response.errorMessage) throw new Error(response.errorMessage);
  const text = response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();
  if (!text || response.stopReason !== 'stop') throw new Error('生成的归档内容不完整，可以重试。');
  return text;
}

const state = new StateSchema({
  offset: z.int().nonnegative(),
  segments: z.array(z.string()),
  raw: z.string().optional(),
  viewpoint: viewpoint.optional(),
});

/** 只接收同步队列已冻结的快照。图内没有书架、讨论存储、授权或发布接口。 */
export async function distillViewpoint(snapshot: unknown, signal = new AbortController().signal) {
  const input = authorizedInput(snapshot);
  const segmentSize = 20_000;
  const segmented = input.length > 24_000;
  const route = ({ offset }: typeof state.State) =>
    segmented && offset < input.length ? 'segment' : 'distill';
  const graph = new StateGraph(state)
    .addNode('segment', async ({ offset, segments }) => {
      const next = offset + segmentSize;
      const part = await traceStep(
        'reading.archive.segment',
        'chain',
        () => ({ segment: offset / segmentSize, characters: Math.min(input.length - offset, segmentSize) }),
        () => generate('archive.segment', input.slice(offset, next), signal),
        (text) => ({ characters: text.length }),
      );
      return { offset: next, segments: [...segments, part] };
    })
    .addNode('distill', async ({ segments }) => {
      const material = segmented ? segments.join('\n\n').slice(0, 70_000) : input;
      const raw = await traceStep(
        'reading.archive.distill',
        'chain',
        () => ({ segments: segments.length, characters: material.length }),
        () => generate('archive.distill', material, signal),
        (text) => ({ characters: text.length }),
      );
      return { raw };
    })
    .addNode('validate', ({ raw }) => {
      let candidate: unknown;
      try {
        candidate = JSON.parse(
          (raw ?? '').replace(/^\x60\x60\x60(?:json)?\s*/iu, '').replace(/\s*\x60\x60\x60$/u, ''),
        );
      } catch {
        throw new Error('模型输出的观点格式无法读取，可以重试。');
      }
      const result = viewpoint.safeParse(candidate);
      if (!result.success) throw new Error('模型返回的观点内容不完整。');
      return { viewpoint: { title: result.data.title.slice(0, 100), markdown: result.data.markdown } };
    })
    .addConditionalEdges(START, route)
    .addConditionalEdges('segment', route)
    .addEdge('distill', 'validate')
    .addEdge('validate', END)
    .compile();
  return traceStep(
    'reading.archive',
    'chain',
    () => ({ segmented, characters: input.length }),
    async () => {
      const output = await graph.invoke(
        { offset: 0, segments: [] },
        {
          signal,
          recursionLimit: Math.ceil(input.length / segmentSize) + 5,
        },
      );
      if (!output.viewpoint) throw new Error('模型返回的观点内容不完整。');
      return output.viewpoint;
    },
    ({ title, markdown }) => ({ title, markdown }),
  );
}
