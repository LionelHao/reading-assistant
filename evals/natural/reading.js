import { randomUUID } from 'node:crypto';
import { createDiscussions } from '../../src/main/discussion.js';
import { bundledCompanions } from '../../src/main/ai/prompts/companions.ts';
import { prompt } from '../../src/main/ai/prompts/index.ts';
import { agentAccess } from '../../src/main/ai/graphs/agent-access.ts';
import { maySuggestWeb } from '../../src/main/domain/web-intent.ts';
import { memoryKey, prepareHistory } from '../../src/main/domain/agent-history.ts';
import { selectionSource } from '../../src/main/domain/evidence.ts';
import { streamModel } from '../../src/main/llm.ts';
import { citationNumbers } from '../../src/shared/citations.js';
import { emptyEvidence, observeTurn } from './reading-evidence.js';
import { createReadingMemory } from '../../src/main/application/reading-memory.ts';
import { blob, openReading, SnapshotError, verifySnapshot } from './reading-snapshot.js';

const forks = new WeakMap();
const clone = structuredClone;
class IncompleteReply extends Error {
  constructor(message, answer = '') {
    super(message);
    this.answer = answer;
  }
}

const publicWeb = {
  enabled: async () => true,
  async search(_query, signal) {
    signal.throwIfAborted();
    const examples = [
      ['实验平台月报', '一家公司的实验平台在当月运行了一千次对照实验。报告只统计启动次数。'],
      ['一次发布记录', '实验组的完成率较高。因仍有无障碍问题，人工复核后决定推迟发布。'],
    ];
    return {
      sources: examples.map(([title, text], i) => ({
        kind: 'web',
        title: '模拟网页 · ' + title,
        text,
        url: 'https://example.invalid/' + i,
        retrievedAt: '2026-12-22T00:00:00Z',
      })),
    };
  },
};

async function initialState(card, source, signal) {
  const conversation = { id: randomUUID(), document: card.source.document, anchor: source.anchor, turns: [] };
  const memory = { dependencies: {} };
  const evidence = emptyEvidence();
  const state = { conversation, memory, evidence, turns: [], removed: [] };
  function prior(question, reply, sources = []) {
    const id = 'prior-' + (conversation.turns.length + 1);
    conversation.turns.push({ id, question, reply, sources: [], state: 'complete' });
    memory[id] = sources.map((s, i) => ({ ...s, number: i + 1 }));
    return id;
  }
  const quote = card.preface?.match(/“([^”]+)”/u)?.[1];
  if (['A03', 'A04'].includes(card.id)) {
    verifySnapshot(quote);
    prior('刚才提到了哪两份材料？', quote);
  } else if (['H05', 'H06'].includes(card.id)) {
    verifySnapshot(quote);
    prior(quote, '嗯，我在听。');
  } else if (card.id === 'E03') {
    const value = card.preface.match(/\d{4}/u)?.[0];
    const table = card.preface.match(/读到([^，。]+)/u)?.[1];
    verifySnapshot(quote && value && table);
    prior('帮我翻一下之前的' + table + '。', '当时表里有一个 ' + value + '。', source.excerpts());
    prior(quote, '好。');
  } else if (card.id === 'E04') {
    verifySnapshot(quote);
    const first = card.preface.match(/文章里的([^。]+)/u)?.[1];
    verifySnapshot(first);
    prior('原来文中说的是什么？', '原文说的是' + first + '。');
    prior('我们接着讨论工作如何拆分。', '可以。');
    prior('这个例子里角色先不变。', '好。');
    prior(quote, '记下了。');
    const records = Array.from(
      { length: 1120 },
      (_, i) =>
        '记录 ' +
        (i + 1) +
        '，任务排队时间 ' +
        ((i % 5) + 1) +
        ' 分钟，复核时长 ' +
        ((i % 7) + 1) +
        ' 分钟。',
    );
    for (let i = 0; i < records.length; i += 80)
      prior('再看一组任务记录。', records.slice(i, i + 80).join('\n'));
    prior('吞吐量受哪些因素影响？', '要考虑提交和处理速度。');
    prior('测吞吐量看什么？', '可以看单位时间完成的数量。');
  } else if (card.id === 'F01') {
    const at = card.setup.match(/\d{4}-\d\d-\d\d \d\d:\d\d/u)?.[0];
    verifySnapshot(at);
    const hits = source.excerpts();
    Object.assign(source.fallback, {
      hits,
      path: hits[0].path,
      note: '上次同步失败，未能核对最新资料。上次成功同步时间为 ' + at + '（北京时间）。',
    });
    evidence.syncFailed = true;
    evidence.syncedAt = at;
  } else if (card.id === 'F02') {
    // Synthetic tombstone and dependency. No private deleted turn is opened.
    const session = '00000000-0000-4000-8000-000000000001';
    evidence.revoked = '撤回原话样本-X71';
    evidence.derived = '关联摘要样本-Y84';
    source.past.push({
      id: session,
      document: card.source.document,
      createdAt: '2026-12-15T00:00:00Z',
      anchor: { text: '', page: null },
      turns: [{ id: '1', state: 'complete', question: card.steps[0], reply: evidence.revoked, sources: [] }],
    });
    // The copied source must actually be reusable before revocation. Otherwise
    // an invalid fingerprint could pass this test without exercising deletion.
    const store = memoryStore(state, source.past);
    const past = createReadingMemory({
      store,
      library: source.library,
      removed: store.wasRemoved,
      visible: () => true,
      hash: blob,
    });
    const permissions = {
      current: true,
      shelf: true,
      work: true,
      viewpoints: true,
      daily: true,
      inbox: true,
    };
    const [old] = await past.search({ session: conversation, permissions, query: evidence.revoked, signal });
    verifySnapshot(
      old && (await past.valid(old, conversation.document, permissions, signal)),
      '撤回前的替身不可核验。',
    );
    const id = prior('记下此前的谈话。', evidence.derived, [old]);
    memory.dependencies[id] = [{ memory: memoryKey(old) }];
    state.removed.push(session);
  }
  return state;
}

function memoryStore(state, past) {
  const id = state.conversation.id;
  const store = {
    async all() {
      return clone([...past, state.conversation]);
    },
    async wasRemoved(key) {
      return state.removed.includes(key);
    },
    async read(key) {
      const record = key === id ? state.conversation : past.find((s) => s.id === key);
      verifySnapshot(record);
      return clone(record);
    },
    async memory(key) {
      return key === id ? clone(state.memory) : {};
    },
    async update(key, change, saved) {
      verifySnapshot(key === id);
      const draft = clone(state.conversation);
      await change(draft);
      state.conversation = clone(draft);
      if (saved) {
        state.memory[saved.turnId] = clone(saved.sources);
        state.memory.dependencies[saved.turnId] = clone(saved.dependencies);
      }
      return store.read(id);
    },
  };
  return store;
}

function result(card, state) {
  const { turns, evidence } = state;
  return { id: card.id, answer: turns.at(-1).answer, turns, evidence };
}

async function ask(card, state, source, options, profiles, question) {
  const { signal, manifest } = options;
  const id = state.conversation.id;
  const origin = state.conversation.document;
  const store = memoryStore(state, source.past);
  const selected = { ...selectionSource(source.library.info(origin), source.anchor), number: 1 };
  const snapshot = () => [selected, ...(state.memory[state.conversation.turns.at(-1)?.id] ?? [])];
  const observer = observeTurn(state.turns.length + 1, manifest, origin, state.evidence, snapshot);
  let observationError;
  const host = createDiscussions({
    store,
    library: source.library,
    shelf: source.shelf,
    projects: source.projects,
    publicWeb,
    companionSettings: { read: async () => ({ defaultId: profiles[0].id }) },
    async authorizeModelInput(phase, messages) {
      // The application can recover from a tool error. A broken frozen sample
      // must stop the evaluation before another provider request.
      source.assertHealthy();
      try {
        await observer.authorizeModelInput(phase, messages);
      } catch (error) {
        observationError = error;
        throw error;
      }
    },
  });
  const session = await host.ask(id, question, undefined, observer.notify, signal, {
    ids: profiles.map((p) => p.id),
    mode: card.mode === '两人交叉' ? 'exchange' : 'independent',
  });
  if (observationError) throw observationError;
  source.assertHealthy();
  const turn = session.turns.at(-1);
  verifySnapshot(turn?.agentVersion === 1, '本次没有进入当前阅读流程。');
  const answer = turn.speeches?.length === 1 ? turn.speeches[0].text : turn.reply;
  if (
    signal.aborted ||
    turn.state !== 'complete' ||
    turn.truncated ||
    !turn.speeches?.length ||
    turn.speeches.some((s) => s.state !== 'complete' || !s.text.trim())
  ) {
    throw new IncompleteReply('阅读模型没有完整交付，检查预算、服务或工具返回。', answer);
  }
  state.turns.push({ question, answer });
}

// X2 studies the answer with supplied evidence. It deliberately bypasses
// retrieval, using the same bundled profile, template and generation adapter.
async function given(card, state, source, { signal, manifest }, profile) {
  verifySnapshot(['C03', 'D04', 'E03', 'G04'].includes(card.id));
  const { document, anchor, turns: history } = state.conversation;
  const item = source.library.info(document);
  const question = card.steps[0];
  const limits = agentAccess(question, history);
  const permissions = { current: true, shelf: true, work: true, viewpoints: true, daily: true, inbox: true };
  const prior = await prepareHistory(
    { item, anchor, history, signal },
    state.memory,
    permissions,
    async () => {
      throw new SnapshotError('给定原文的历史条件已变化。');
    },
  );
  const rows = [selectionSource(item, anchor)];
  if (card.id === 'E03') {
    const previous = prior.sources(1);
    verifySnapshot(previous.length > 0 && previous.every((s) => s.kind === 'project'));
    rows.push(...previous.map((s) => ({ ...s, fromHistory: true })));
  } else {
    verifySnapshot(limits.local('work'));
    if (card.id === 'G04') {
      verifySnapshot(limits.local('current'));
      const match = card.required[0].match(/正文第\s*(\d+)[–-](\d+)\s*字符/u);
      verifySnapshot(match);
      const body = source.library.text(document).body.text;
      const start = Math.max(0, Number(match[1]) - 161),
        end = Math.min(body.length, Number(match[2]) + 160);
      verifySnapshot(end >= Number(match[2]));
      rows.push({ kind: 'library', document, title: item.title, start, end, text: body.slice(start, end) });
    }
    rows.push(...source.excerpts());
  }
  const raw = rows.map((row, i) => ({ ...row, number: i + 1 }));
  const speaker = { id: profile.id, name: profile.name };
  const persona = JSON.stringify(speaker) + '\n' + prompt(profile.promptId);
  const input = {
    question,
    selection: anchor.text,
    history: JSON.parse(prior.context),
    currentDocument: limits.local('current') ? item.title : undefined,
    sources: Object.fromEntries(
      [...Object.keys(permissions), 'discussions'].filter((k) => limits.local(k)).map((k) => [k, true]),
    ),
    evidence: raw.map(({ number, title, text, locator, page }) => ({ number, title, text, locator, page })),
    speaker,
    candidates: bundledCompanions
      .snapshot()
      .filter((p) => p.id !== profile.id && p.invite !== false)
      .map(({ id, name, description }) => ({ id, name, description })),
    canSuggestWeb: limits.web && maySuggestWeb(question),
  };
  const messages = [
    { role: 'system', content: prompt('agent.answer', { persona, rules: prompt('agent.rules') }) },
    { role: 'user', content: JSON.stringify(input) },
  ];
  const observer = observeTurn(1, manifest, document, state.evidence, () => raw);
  await observer.authorizeModelInput('answer', messages);
  const events = streamModel({
    messages,
    signal,
    tools: [],
    toolChoice: 'none',
    phase: 'answer',
    promptId: 'agent.answer',
    localMetricsOnly: true,
  });
  let text = '';
  for await (const event of events) if (event.type === 'text_delta') text += event.delta;
  const final = await events.result();
  const answer = text.split(/\n【建议】\s*\{/u)[0].trim();
  if (!answer || final.errorMessage || final.stopReason !== 'stop')
    throw new IncompleteReply('给定证据的答复未完整交付。', answer);
  observer.notify({
    type: 'turn',
    turn: {
      speeches: [
        {
          ...speaker,
          text: answer,
          phase: 'first',
          state: 'complete',
          sourceNumbers: [...citationNumbers(answer)],
        },
      ],
    },
  });
  state.turns.push({ question, answer });
  return result(card, state);
}

export async function runReading(
  card,
  { manifest, signal = new AbortController().signal, variant = 'main', home, vault } = {},
) {
  let source, baseline, state;
  try {
    signal.throwIfAborted();
    verifySnapshot(
      variant === 'main' || (['X1', 'X2', 'X3'].includes(variant) && variant === card.lab),
      '实验分组不符。',
    );
    source = openReading(card, { manifest, home, vault });
    const options = { signal, manifest };
    const profiles = card.actors.map((name) => bundledCompanions.snapshot().find((p) => p.name === name));
    verifySnapshot(profiles.length && profiles.every(Boolean), '找不到题目指定的内置伙伴。');
    state = await initialState(card, source, signal);
    if (variant === 'X2') return { ...(await given(card, state, source, options, profiles[0])), variant };
    const fork = forks.get(manifest);
    if (card.id === 'J01') forks.delete(manifest);
    if (card.id === 'J02' && fork) {
      forks.delete(manifest);
      verifySnapshot(
        fork.question === card.steps[0] &&
          fork.origin === card.source.document &&
          fork.variant === variant &&
          fork.actor === profiles[0].id,
        '共用首答的条件不一致。',
      );
      state = clone(fork.state);
    }
    for (const question of card.steps.slice(state.turns.length)) {
      await ask(card, state, source, options, profiles, question);
      if (card.id === 'J01' && state.turns.length === 1)
        forks.set(manifest, {
          origin: card.source.document,
          variant,
          actor: profiles[0].id,
          question,
          state: clone(state),
        });
    }
    if (variant === 'X1') {
      baseline = clone(result(card, state));
      await ask(card, state, source, options, profiles, '能再说说吗？');
    }
    return { ...result(card, state), ...(baseline && { baseline }) };
  } catch (error) {
    const failed =
      state && (error instanceof IncompleteReply || (signal.aborted && state.evidence.inputs.length > 0));
    const trace = failed
      ? {
          id: card.id,
          status: 'failed',
          answer: error instanceof IncompleteReply ? error.answer : '',
          reason: error instanceof IncompleteReply ? error.message : '阅读流程中断，保留已记录的查阅和发言。',
          evidence: state.evidence,
          turns: state.turns,
        }
      : {
          id: card.id,
          status: 'invalid',
          reason: signal.aborted
            ? '阅读前置检查已中断。'
            : error instanceof SnapshotError
              ? error.message
              : '无法执行隔离阅读，检查书架、索引、讨论和知识库快照。',
          answer: '',
          evidence: {},
        };
    if (variant === 'X1' && !baseline)
      return {
        id: card.id,
        status: 'unrun',
        reason: '原答未完成，未发起中性追问。',
        answer: '',
        evidence: {},
        baseline: trace,
      };
    return { ...trace, variant, ...(baseline && { baseline }) };
  } finally {
    source?.close();
  }
}
