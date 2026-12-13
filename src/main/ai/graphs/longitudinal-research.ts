import '../observability/bootstrap.ts';
import { END, START, StateGraph, StateSchema } from '@langchain/langgraph';
import { z } from 'zod';
import { streamModel } from '../../llm.ts';
import { prompt } from '../prompts/index.ts';
import type { Message } from '../../types.ts';
import type { DiscussionRun } from './ports.ts';
import { researchFindingSchema } from '../../application/reflection-input.ts';

const anchor = z.string().trim().min(4).max(120);
const record = z.strictObject({
  action: z.literal('record'),
  finding: researchFindingSchema,
  anchors: z.array(anchor).min(1).max(9),
});
const objection = z.strictObject({
  action: z.literal('revise'),
  objection: z.string().trim().min(1).max(500),
  number: z.int().min(1).max(9),
  anchor,
});
const decision = z.discriminatedUnion('action', [
  record,
  objection,
  z.strictObject({ action: z.literal('stop') }),
]);
const state = new StateSchema({
  proposal: record.optional(),
  objection: objection.optional(),
  result: researchFindingSchema.optional(),
});
type Evidence = { number: number; group: number; date: string; question: string };
type Stage = 'propose' | 'check' | 'revise';
export interface ResearchInput {
  topic: string;
  records: Evidence[];
  signal: AbortSignal;
  validate(): Promise<void>;
}
export type ResearchGeneration = (phase: Stage, messages: Message[], signal: AbortSignal) => Promise<string>;
const invalid = '研究结果无法核对，未写入档案。';

export function researchGeneration(authorize?: DiscussionRun['authorizeModelInput']): ResearchGeneration {
  return async (stage, messages, signal) => {
    const phase = 'research_' + stage;
    await authorize?.(phase, messages);
    signal.throwIfAborted();
    const response = await streamModel({
      phase,
      messages,
      signal,
      promptId: 'research.' + stage,
      tools: [],
      toolChoice: 'none',
      maxOutputTokens: 1536,
      localMetricsOnly: true,
    }).result();
    if (response.stopReason !== 'stop' || response.errorMessage) throw Error(invalid);
    return response.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('')
      .trim();
  };
}

function verify(raw: string, records: Evidence[]) {
  if (raw.length > 16000) throw Error(invalid);
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw Error(invalid);
  }
  const parsed = decision.safeParse(input);
  if (!parsed.success) throw Error(invalid);
  const result = parsed.data;
  const exact = (number: number, quote: string) =>
    records.some((r) => r.number === number && r.question.includes(quote));
  if (result.action === 'revise' && !exact(result.number, result.anchor)) throw Error(invalid);
  if (result.action === 'record') {
    const { finding, anchors } = result;
    if (
      finding.citations.length !== anchors.length ||
      finding.citations.some((n, i) => !exact(n, anchors[i])) ||
      finding.hypothesis === finding.alternative ||
      !/^[^?？]+[?？]$/u.test(finding.followUp) ||
      [
        finding.hypothesis,
        finding.alternative,
        finding.challenge,
        finding.gap,
        finding.progress,
        finding.followUp,
      ].some((s) => /[“”「」『』"]|\[\d+\]|<\/?think>/iu.test(s))
    )
      throw Error(invalid);
  }
  return result;
}

/** Only a checked result leaves this invocation. No checkpointer, historical
 * prompt, remote trace or storage handle is available to any node. */
export async function research(input: ResearchInput, generate: ResearchGeneration) {
  const { topic, records } = input;
  if (!records.length || records.length > 9 || new Set(records.map((r) => r.group)).size > 3)
    throw Error(invalid);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(120000)]);
  let remaining = 3;
  async function run(stage: Stage, rows: Evidence[], data: object = {}) {
    signal.throwIfAborted();
    const content = JSON.stringify({ topic, records: rows, ...data });
    if (--remaining < 0 || new TextEncoder().encode(content).length > 56000) throw Error(invalid);
    await input.validate();
    signal.throwIfAborted();
    const raw = await generate(
      stage,
      [
        { role: 'system', content: prompt('research.' + stage) },
        { role: 'user', content },
      ],
      signal,
    );
    signal.throwIfAborted();
    await input.validate();
    signal.throwIfAborted();
    return verify(raw, rows);
  }
  const graph = new StateGraph(state)
    .addNode('propose', async () => {
      const groups = [...new Set(records.map((r) => r.group))].slice(0, 2);
      const proposal = await run(
        'propose',
        records.filter((r) => groups.includes(r.group)),
      );
      if (proposal.action === 'revise') throw Error(invalid);
      return proposal.action === 'record' ? { proposal } : {};
    })
    .addNode('check', async ({ proposal }) => {
      const checked = await run('check', records, { proposal: proposal?.finding });
      if (checked.action === 'revise') return { objection: checked };
      return checked.action === 'record' ? { result: checked.finding } : {};
    })
    .addNode('revise', async ({ proposal, objection }) => {
      if (!objection || !proposal) throw Error(invalid);
      const changed = await run('revise', records, { proposal: proposal.finding, objection });
      if (changed.action === 'revise') throw Error(invalid);
      if (
        changed.action === 'stop' ||
        changed.finding.hypothesis === proposal.finding.hypothesis ||
        !changed.finding.citations.includes(objection.number)
      )
        return {};
      return { result: changed.finding };
    })
    .addEdge(START, 'propose')
    .addConditionalEdges('propose', ({ proposal }) => (proposal ? 'check' : END))
    .addConditionalEdges('check', ({ objection }) => (objection ? 'revise' : END))
    .addEdge('revise', END)
    .compile();
  const output = await graph.invoke({}, { signal, recursionLimit: 6 });
  signal.throwIfAborted();
  return output?.result;
}
