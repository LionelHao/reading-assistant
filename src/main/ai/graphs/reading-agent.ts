import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { prepareHistory, type HistoryMemory, type HistoryDependency } from '../../domain/agent-history.ts';
import { speechTranscript, type CompanionSources } from '../../domain/companions.ts';
import { addSources, selectionSource } from '../../domain/evidence.ts';
import { maySuggestWeb } from '../../domain/web-intent.ts';
import type { AssistantMessage, Message, ToolCall } from '../../types.ts';
import { complete, ModelResponseError } from '../chains/answer.ts';
import { parseSuggestion } from '../chains/companion.ts';
import { prompt } from '../prompts/index.ts';
import { agentTools, type ToolSpec } from '../tools/registry.ts';
import { readingTools } from './agent-tools.ts';
import { approvedSpeakers, responseContext } from './companions.ts';
import type { DiscussionRun } from './ports.ts';

interface AgentRun extends DiscussionRun {
  memory: HistoryMemory;
  dependencies: HistoryDependency[];
  permissions: CompanionSources;
  validate(): Promise<void>;
}
const textOf = (msg: AssistantMessage) =>
  msg.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
const maxRounds = 3;

async function prepare(run: AgentRun) {
  const { turn, anchor, item, signal, validate } = run;
  if (!run.companions || !turn.speeches) throw new Error('缺少阅读伙伴。');
  const companions = run.companions;
  const slots = approvedSpeakers(run);
  const shared = slots.length > 1;
  const speeches = turn.speeches;
  const rules = prompt('agent.rules');
  await validate();
  const history = await prepareHistory(run, run.memory, run.permissions, async (text) => {
    run.progress('正在整理较早的讨论…');
    try {
      const result = await complete(run, 'history', {
        promptId: 'agent.compress',
        mode: 'ignore',
        localMetricsOnly: true,
        maxOutputTokens: 3000,
        messages: [
          { role: 'system', content: prompt('agent.compress') },
          { role: 'user', content: text },
        ],
      });
      return result.stopReason === 'length' ? '' : textOf(result);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ModelResponseError) return '';
      throw error;
    }
  });
  run.dependencies.push(...history.dependencies);
  const access = readingTools(run, history, run.permissions, validate, run.dependencies);
  const selection = run.personalSelection?.length
    ? addSources(
        turn,
        run.personalSelection.map((text) => selectionSource(item, { text, page: null })),
      )
    : anchor.text
      ? addSources(turn, [selectionSource(item, anchor)])
      : [];
  const candidates = companions.suggest
    ? companions.roster
        .filter((p) => p.invite !== false && p.id !== slots[0].profile.id)
        .map(({ id, name, description }) => ({ id, name, description }))
    : [];
  const canSuggestWeb =
    companions.suggest &&
    access.limits.web &&
    maySuggestWeb(turn.question) &&
    Boolean(await run.publicWeb?.enabled());
  const observations: Message[] = [];
  let rounds = 0;
  let index = 0;
  let last: AssistantMessage | undefined;
  let advertised: ToolSpec[] = [];
  const firstRound = () =>
    slots[index].speech.phase === 'response'
      ? (companions.firstRound ?? speeches)
          .filter((s) => s.phase === 'first')
          .map(({ name, text }) => ({ name, text }))
      : undefined;
  const historyData: unknown = JSON.parse(history.context);
  const input = () => ({
    question: turn.question,
    selection: anchor.text,
    history: historyData,
    currentDocument:
      !run.noCurrentDocument && access.limits.local('current') && run.permissions.current
        ? item.title
        : undefined,
    sources: access.describe(),
    evidence: selection.map(({ text, number }) => ({ text, number })),
    firstRound: firstRound(),
    invitationReason: companions.invitationReason,
    previousAnswer: companions.previousAnswer,
  });

  async function lookup(response: AssistantMessage) {
    const calls = response.content.filter((b) => b.type === 'toolCall');
    if (
      !calls.length ||
      calls.length > 24 ||
      calls.some((c) => !c.id || !c.name) ||
      new Set(calls.map((c) => c.id)).size !== calls.length
    )
      throw new Error('模型返回的工具调用无法读取。');
    const readOnly = rounds === maxRounds;
    if (!readOnly) access.latestDocuments.clear();
    rounds++;
    observations.push(response);
    const cache = new Map<string, Message>();
    for (const call of calls) {
      signal.throwIfAborted();
      const key = JSON.stringify([call.name, call.argumentsJson]);
      const repeated = cache.get(key);
      if (repeated?.role === 'toolResult') observations.push({ ...repeated, toolCallId: call.id });
      else {
        const result = await access.execute(call, advertised, readOnly);
        observations.push(result);
        cache.set(key, result);
      }
    }
    await run.publish();
  }
  if (companions.approvedQuery) {
    advertised = [agentTools.webSearch];
    const call: ToolCall = {
      type: 'toolCall',
      name: 'webSearch',
      argumentsJson: JSON.stringify({ query: companions.approvedQuery }),
      id: 'approved-web',
    };
    await lookup({ role: 'assistant', stopReason: 'toolUse', content: [call] });
  }

  async function model(deciding: boolean) {
    await validate();
    signal.throwIfAborted();
    const { profile, speech } = slots[index];
    const coordinating = shared && deciding;
    const extraRead = rounds === maxRounds && access.latestDocuments.size > 0;
    advertised = !deciding ? [] : rounds < maxRounds ? access.tools() : extraRead ? [agentTools.read] : [];
    const answering = !advertised.length;
    if (coordinating && !advertised.length) return 'speaker';
    const data = input();
    const persona =
      profile.soul === undefined
        ? prompt(profile.promptId)
        : prompt('companions.identity', { name: profile.name, soul: JSON.stringify(profile.soul) });
    const promptId = coordinating ? 'agent.shared' : 'agent.answer';
    const speaker = { id: profile.id, name: profile.name };
    const contextRules =
      rules +
      '\n' +
      JSON.stringify({
        lookup: {
          mode: answering ? 'answer' : extraRead ? 'readOnly' : 'lookup',
          remaining: answering ? 0 : Math.max(0, maxRounds - rounds),
          ...(!answering && extraRead ? { documentRefs: [...access.latestDocuments] } : {}),
        },
      });
    const system = coordinating
      ? prompt(promptId, { rules: contextRules })
      : prompt(promptId, { persona: JSON.stringify(speaker) + '\n' + persona, rules: contextRules });
    const messages: Message[] = [
      {
        role: 'system',
        content: answering ? system + '\n' + prompt('agent.finish') : system,
      },
      {
        role: 'user',
        content: JSON.stringify({
          ...data,
          ...(coordinating
            ? {
                shared: true,
                participants: companions.profiles.map(({ name, description }) => ({ name, description })),
              }
            : { speaker, candidates, canSuggestWeb }),
        }),
      },
      ...observations,
    ];
    run.progress(deciding && !rounds ? '正在理解问题…' : '正在组织回答…');
    // Hold only a possible control-line prefix. Every other token is durable before it appears.
    const marker = '【建议】';
    const prefix = speech.text ? speech.text + '\n\n' : '';
    let raw = '';
    async function show(delta: string, flush = false) {
      raw += delta;
      const start = raw.indexOf('\n' + marker);
      const metadata =
        start >= 0 &&
        (!flush ||
          raw
            .slice(start + 1 + marker.length)
            .trimStart()
            .startsWith('{'));
      let visible = metadata ? raw.slice(0, start) : raw;
      if (!flush && start < 0) {
        const pos = raw.lastIndexOf('\n');
        if (pos >= 0 && ('\n' + marker).startsWith(raw.slice(pos))) visible = raw.slice(0, pos);
      }
      if (!visible.trim()) return;
      visible = prefix + visible;
      if (visible === speech.text) return;
      if (speech.state === 'pending' || (prefix && speech.text.length < prefix.length)) {
        responseContext(run, speech);
        speech.state = 'streaming';
        speech.sourceNumbers = turn.sources.map((s) => s.number);
      }
      speech.text = visible;
      turn.reply = speechTranscript(speeches);
      await run.publish();
    }

    try {
      const result = await complete(
        run,
        coordinating ? 'shared' : 'answer',
        {
          messages,
          promptId,
          mode: coordinating ? 'ignore' : 'buffer',
          tools: advertised,
          choice: advertised.length ? 'auto' : 'none',
          localMetricsOnly: !!run.personalSelection || history.context !== '[]' || observations.length > 0,
        },
        show,
      );
      if (result.stopReason === 'toolUse') {
        last = result;
        return 'tools';
      }
      if (coordinating) {
        const question = textOf(result).trim();
        if (!question || question === 'READY') return 'speaker';
        speeches.splice(1);
        await show(question, true);
      } else await show('', true);
      if (!speech.text.trim()) throw new ModelResponseError('模型未返回正文。');
      const markerAt = raw.indexOf('\n' + marker);
      if (markerAt >= 0 && companions.suggest && result.stopReason === 'stop') {
        const suggestion = parseSuggestion(raw.slice(markerAt + 1 + marker.length).trim());
        if (
          suggestion?.kind === 'invite'
            ? candidates.some((p) => p.id === suggestion.partnerId)
            : suggestion && canSuggestWeb && access.safeQuery(suggestion.query)
        )
          turn.suggestion = suggestion;
      }
      speech.state = 'complete';
      if (last?.stopReason !== 'length') last = result;
    } catch (error) {
      if (!(error instanceof ModelResponseError) || !shared || coordinating) throw error;
      speech.state = 'failed';
      turn.error = '部分伙伴的模型请求未能完成。';
    }
    await run.publish();
    if (!shared || coordinating || ++index >= slots.length) return 'end';
    if (slots[index].speech.phase !== speech.phase) {
      if (speeches.some((s) => s.state === 'failed') || last?.stopReason === 'length') {
        speeches.splice(index);
        return 'end';
      }
      return 'decide';
    }
    return 'speaker';
  }
  return {
    model,
    retrieve: async () => {
      if (
        !last ||
        last.stopReason !== 'toolUse' ||
        rounds > maxRounds ||
        (rounds === maxRounds && !access.latestDocuments.size)
      )
        throw new Error('检索步骤已结束。');
      await lookup(last);
    },
    result: () => last,
  };
}

// Only the next transition crosses graph nodes. Private material stays in the invocation's
// closure, outside checkpoints, events, sync snapshots and automatic tracing.
type Step = 'tools' | 'speaker' | 'decide' | 'end';
const state = Annotation.Root({ next: Annotation<Step>() });
const context = z.object({ agent: z.custom<Awaited<ReturnType<typeof prepare>>>() });
function execution(value: z.infer<typeof context> | undefined) {
  if (!value) throw new Error('缺少当前讨论。');
  return value.agent;
}
const graph = new StateGraph(state, { context })
  .addNode('decide', async (_, config) => ({ next: await execution(config.context).model(true) }))
  .addNode('tools', async (_, config) => {
    await execution(config.context).retrieve();
    return {};
  })
  .addNode('speaker', async (_, config) => ({ next: await execution(config.context).model(false) }))
  .addEdge(START, 'decide')
  .addConditionalEdges('decide', (s) => s.next, { tools: 'tools', speaker: 'speaker', end: END })
  .addEdge('tools', 'decide')
  .addConditionalEdges('speaker', (s) => s.next, { speaker: 'speaker', decide: 'decide', end: END })
  .compile({ name: 'reading.agent' });

export async function runReadingAgent(run: AgentRun) {
  const agent = await prepare(run);
  await graph.invoke(
    { next: 'decide' },
    { context: { agent }, recursionLimit: 14 + (run.turn.speeches?.length ?? 1) },
  );
  run.signal.throwIfAborted();
  return agent.result() ?? null;
}
