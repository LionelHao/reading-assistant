import '../src/main/ai/observability/bootstrap.ts';
import { planRetrievalIntent } from '../src/main/ai/chains/retrieval-intent.ts';
import { runDiscussion } from '../src/main/ai/graphs/discussion.ts';
import { traceSettings } from '../src/main/ai/observability/transport.ts';
import { promptAsset } from '../src/main/ai/prompts/index.ts';
import ReadingRAG from '../src/shared/reading-rag.cjs';

const origin = { id: 'guide', kind: 'txt', title: '智能系统导读' };
const second = { id: 'rl', kind: 'txt', title: '强化学习入门' };
const scopes = new Set(['current', 'selection', 'other', 'shelf', 'projects', 'all']);

function vaultFixture(fixture, query) {
  if (fixture === 'unavailable') return { hits: [], note: '个人知识库尚未连接。' };
  if (fixture === 'interview' && /agent|智能体/iu.test(query)) {
    return {
      hits: [
        {
          kind: 'project',
          title: '工作流与自主 Agent 如何选型？',
          path: '30-Knowledge/面试经验/合成题库.md',
          locator: 'L33-L36',
          interviewQuestion: true,
          text: '### 工作流与自主 Agent 如何选型？\n\n固定步骤走工作流，下一步取决于中间结果时允许智能体在授权范围内选择。',
        },
      ],
    };
  }
  if (['added', 'changed'].includes(fixture) && query.includes('星槐')) {
    const value = fixture === 'added' ? 'QV17' : 'QV42';
    return {
      hits: [
        {
          kind: 'project',
          title: '星槐编号',
          path: '30-Knowledge/合成记录.md',
          locator: 'L1-L3',
          text: '星槐编号为 ' + value + '。',
        },
      ],
    };
  }
  return { hits: [] };
}

function retrievalPorts({ selection, webEnabled, fixture }, queries) {
  return {
    library: { list: async () => ({ items: [origin, second] }) },
    shelf: {
      async search(query, options) {
        let source = 'shelf';
        if (options.only) source = options.only === origin.id ? 'current' : 'named';
        else if (options.exclude) source = 'other';
        else if (options.allowedDocuments?.length === 1 && options.allowedDocuments[0] === second.id)
          source = 'named';
        queries.push({ source, query });
        return [];
      },
    },
    projects: {
      async search(query) {
        queries.push({ source: 'projects', query });
        return vaultFixture(fixture, query);
      },
    },
    portable: {
      async prepare(request) {
        const { scope, queries: planned } = request.retrieval;
        // The shared engine deduplicates local terms before ranking. Its selection path
        // uses the fixed anchor directly and never searches either catalogue.
        const seen = new Set();
        for (const { localQuery } of planned) {
          const key = localQuery.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
          if (!seen.has(key)) queries.push({ source: scope, query: localQuery });
          seen.add(key);
        }
        const books = scope === 'selection' ? [] : [{ ...origin, pages: [selection ?? ''] }];
        return ReadingRAG.prepare(request, books, [], promptAsset('portable.answer'));
      },
    },
    publicWeb: {
      enabled: async () => webEnabled !== false,
      async search(query) {
        queries.push({ source: 'web', query });
        const sources = [];
        if (fixture === 'web' && /大气河|atmospheric river/iu.test(query)) {
          sources.push({
            kind: 'web',
            title: '合成气象词典',
            url: 'https://weather.example/atmospheric-river',
            text: '大气河是大气中集中输送水汽的狭长区域。',
          });
        }
        return { sources };
      },
    },
  };
}

// Observe the adapter exchange before host overrides are applied. Keep just the proposed
// retrieval fields. Never return raw model requests, reasoning, or transport diagnostics.
function observePlanner(output, data, response) {
  output.plannerSelection = Boolean(data.selection);
  output.plannerHistory = Boolean(data.history?.length);
  output.webAllowed = data.bounds.allowWeb;
  output.locked = data.bounds.locked;
  output.onlyWeb = data.bounds.onlyWeb;
  output.boundScope = data.bounds.scope;
  if (response.stopReason !== 'stop') return;
  let proposal;
  try {
    proposal = JSON.parse(response.text);
  } catch {
    output.invalidProposal = true;
    return;
  }
  if (scopes.has(proposal?.scope)) output.proposedScope = proposal.scope;
  if (Array.isArray(proposal?.queries)) {
    output.proposedQueries = proposal.queries
      .slice(0, 3)
      .filter((row) => typeof row?.localQuery === 'string')
      .map(({ localQuery, webQuery }) => ({
        localQuery: localQuery.slice(0, 256),
        ...(typeof webQuery === 'string' && { webQuery: webQuery.slice(0, 256) }),
      }));
  }
}

function observeRun(output, inputs, beforeModel) {
  return {
    event() {},
    async stage(name, attributes, work) {
      if (name === 'reading.model') {
        beforeModel();
        output.modelCalls++;
        return work(undefined, ({ requestBody, response }) => {
          const { messages } = JSON.parse(requestBody);
          const data = JSON.parse(messages.at(-1).content);
          if (attributes.phase === 'retrieval_intent') observePlanner(output, data, response);
          else {
            output.answerHistory = messages.length > 2 || Boolean(data.history?.length);
            output.answerSelection = Boolean(
              data.selection ||
              (inputs.selection && data.evidence?.some((e) => e.text.includes(inputs.selection))),
            );
          }
        });
      }
      const result = await work();
      if (name === 'reading.graph' && attributes.node === 'route') {
        const { policy } = result;
        output.route = policy.route ?? policy.kind;
        output.clarified = policy.kind === 'clarification';
        output.scope = output.clarified ? 'clarification' : policy.mode;
      }
      return result;
    },
  };
}

export async function runIntentCase(inputs, { signal, beforeModel }) {
  if (traceSettings()) throw new Error('意图评测需要关闭常规远程追踪。');
  signal.throwIfAborted();
  const turn = { question: inputs.question, reply: '', sources: [], lookupVersion: 2 };
  const output = {
    proposedScope: null,
    proposedQueries: [],
    scope: null,
    route: null,
    clarified: false,
    queries: [],
    plannerSelection: false,
    plannerHistory: false,
    answerSelection: false,
    answerHistory: false,
    webAllowed: false,
    locked: false,
    onlyWeb: false,
    boundScope: null,
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    missingUsage: 0,
  };
  let budgetRefused = false;
  function reserveCall() {
    try {
      beforeModel();
    } catch (error) {
      budgetRefused = true;
      throw error;
    }
  }
  const run = {
    ...retrievalPorts(inputs, output.queries),
    item: origin,
    anchor: { scope: inputs.selection ? 'selection' : 'document', text: inputs.selection ?? '', page: null },
    body: { text: inputs.selection ?? '' },
    history: (inputs.history ?? []).map(({ question, reply }) => ({
      question,
      reply,
      state: 'complete',
      sources: [],
    })),
    turn,
    signal,
    useChapterNotes: false,
    planIntent: planRetrievalIntent,
    tracing: observeRun(output, inputs, reserveCall),
    async publish() {},
    progress() {},
  };
  try {
    await runDiscussion(run);
  } catch (error) {
    signal.throwIfAborted();
    if (budgetRefused) throw error;
    if (error.message === '检索规划格式无效，本轮未执行检索。') output.error = 'invalid_plan';
    else if (!output.scope) output.error = 'planning_failed';
    else output.error = 'execution_failed';
  }
  for (const row of turn.modelRuns ?? []) {
    if (row.usage) {
      output.inputTokens += row.usage.input;
      output.outputTokens += row.usage.output;
    }
  }
  output.missingUsage = output.modelCalls - (turn.modelRuns ?? []).filter((row) => row.usage).length;
  return {
    ...output,
    reply: turn.reply,
    lookups: turn.lookups ?? [],
    sources: turn.sources,
    searchNote: turn.searchNote ?? '',
  };
}
