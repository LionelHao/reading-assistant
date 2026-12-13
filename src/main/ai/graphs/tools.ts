import { addSources, normalized, recordBookLookups, serializeEvidence } from '../../domain/evidence.ts';
import { bookSearchTool, parseToolArguments, searchTool } from '../../tools.ts';
import type { AssistantMessage, Message, ToolCall } from '../../types.ts';
import { traceData, traceStep } from '../observability/runtime.ts';
import { rankCollection } from '../rag/collection-ranking.ts';
import { otherBooks, projectNotes, searchBook, traceLocation } from '../retrievers/reading.ts';
import { withEvidence, type AnswerRequest } from '../chains/answer.ts';
import type { Prepared } from './context.ts';
import type { DiscussionRun } from './ports.ts';
import type { DesktopRoute } from './routing.ts';

export function toolInput(call: ToolCall) {
  let args: unknown;
  try {
    args = JSON.parse(call.argumentsJson);
  } catch {
    // Invalid JSON is still a model output, never include the parser's exception.
    args = call.argumentsJson;
  }
  return { tool_call_id: call.id, arguments: args };
}

async function externalEvidence(run: DiscussionRun, route: DesktopRoute, call: ToolCall) {
  const args = parseToolArguments(call, searchTool);
  if (!args || !args.query.trim() || route.limit === 'current' || route.limit === 'selection') return null;
  const { tracing, progress, turn } = run;
  const { verification } = route;
  const scope = route.limit || verification || args.source;
  if (scope === 'document') return null;
  progress(verification ? '正在查找可核对的独立来源…' : '正在查找相关资料…');
  const [projects, shelf] = await Promise.all([
    scope === 'shelf'
      ? { hits: [], note: undefined }
      : projectNotes(run, args.query, args.project, args.overview),
    scope === 'projects' ? [] : otherBooks(run, args.query),
  ]);
  const candidates = rankCollection(shelf, projects.hits);
  const subjects = (args.subjects || []).map((subject) => normalized(subject).toLowerCase()).filter(Boolean);
  const attributes = (args.claimTerms || [])
    .map((term) => normalized(term).toLowerCase())
    .filter((term) => term && !subjects.includes(term));
  const results = verification
    ? candidates.filter((candidate) => {
        const content = normalized(candidate.title + candidate.text).toLowerCase();
        return (
          subjects.some((subject) => content.includes(subject)) &&
          attributes.some((attribute) => content.includes(attribute))
        );
      })
    : candidates;
  turn.lookups ??= [];
  turn.lookups.push({
    query: args.query,
    shelfMatches: scope === 'projects' ? null : shelf.length,
    projectMatches: scope === 'shelf' || projects.note ? null : projects.hits.length,
    ...(projects.note && { projectUnavailable: true }),
    ...(verification && { subjectMatches: results.length }),
  });
  const notes = [];
  if (projects.note) {
    notes.push(projects.note);
    turn.searchNote = projects.note;
  }
  if (verification && !results.length) notes.push('本轮没有找到同时涉及该主体与待核查事实的原文。');
  const evidence = addSources(turn, results);
  tracing.event('reading.retrieval_result', {
    scope,
    candidateCount: candidates.length,
    retainedCount: results.length,
  });
  await run.publish();
  return { evidence, notes };
}

export async function executeTools(
  run: DiscussionRun,
  route: DesktopRoute,
  prepared: Prepared,
  first: AssistantMessage,
): Promise<AnswerRequest> {
  const { turn, tracing, signal } = run;
  const messages: Message[] = [...prepared.request.messages, first];
  const calls = first.content.filter((block) => block.type === 'toolCall');
  for (const [index, call] of calls.entries()) {
    signal.throwIfAborted();
    const allowed = route.tools.some((tool) => tool.name === call.name);
    const name =
      call.name === bookSearchTool.name || call.name === searchTool.name
        ? call.name
        : 'reading.tool.rejected';
    await traceStep(
      name,
      'tool',
      () => toolInput(call),
      async () => {
        const result = { role: 'toolResult' as const, toolCallId: call.id, toolName: call.name };
        if (index >= 3) {
          const content = '本轮最多处理三次检索。';
          messages.push({ ...result, content, isError: true });
          traceData(() => ({ outputs: { isError: true, result: content } }));
          return;
        }
        if (allowed && call.name === bookSearchTool.name && !turn.bookLookups) {
          const request = parseToolArguments(call, bookSearchTool);
          if (request && request.queries.every((entry) => entry.query.trim())) {
            run.progress('正在查找本书相关章节的原文…');
            const groups = recordBookLookups(
              turn,
              request.queries,
              await searchBook(run, request.queries, 'tool'),
            );
            await run.publish();
            traceData(() => ({ outputs: { isError: false, result: { groups } } }));
            return;
          }
        }
        const found =
          allowed && call.name === searchTool.name ? await externalEvidence(run, route, call) : null;
        if (!found) tracing.event('reading.retrieval_rejected', { reason: 'invalid_tool_arguments' });
        const sources = found?.evidence ?? [];
        const evidence = serializeEvidence(sources);
        const notes = found?.notes ?? ['检索请求参数无效。'];
        messages.push({ ...result, isError: !found, content: JSON.stringify({ evidence, notes }) });
        traceData(() => ({
          outputs: {
            isError: !found,
            result: {
              evidence: evidence.map(({ number, text, page }, index) => {
                const { title, path, locator, sectionPath } = traceLocation(sources[index]);
                return { number, title, text, page, path, locator, sectionPath };
              }),
              notes,
            },
          },
        }));
      },
    );
  }
  if (turn.bookLookups)
    return withEvidence('discussion.grouped', prepared.history, {
      ...prepared.input,
      groups: turn.bookLookups,
      evidence: serializeEvidence(turn.sources),
    });
  return { promptId: prepared.request.promptId, messages, tools: route.tools };
}
