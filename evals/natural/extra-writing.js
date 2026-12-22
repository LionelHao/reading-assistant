import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { runWriting } from '../../src/main/ai/graphs/writing.ts';
import { writingMessages } from '../../src/main/ai/chains/writing.ts';
import { prompt } from '../../src/main/ai/prompts/index.ts';
import { contentTerms } from '../../src/main/ai/rag/evidence-grade.ts';
import { createWritingService } from '../../src/main/application/writing-service.ts';
import { newWork } from '../../src/main/application/writing-edits.ts';
import { workSchema } from '../../src/main/application/writing-input.ts';
import { noteScope } from '../../src/main/domain/companion-context.ts';
import { archivedRoundUrl } from '../../src/main/domain/discussion-recall.ts';
import { createWritingSources } from '../../src/main/infrastructure/writing-sources.js';
import { checkWorkspaceRequest } from '../../src/main/application/workspace.ts';
import { workspaceActions } from '../../src/main/bootstrap/workspace.js';
import { check, readBlob, speaker } from './extra-source.js';

function piece(path, lines, line, endLine) {
  return {
    source: 'work',
    title: basename(path, '.md'),
    origin: path,
    locator: 'L' + line + '-L' + endLine,
    text: lines
      .slice(line - 1, endLine)
      .join('\n')
      .trim(),
  };
}

// An isolated keyword index of the frozen work corpus. The model has to choose
// the tool and query. Ranking never receives the expected file or line range.
function projectSnapshot(context) {
  const { notes, indexRevision: sha } = context.manifest ?? {};
  let chunks;
  function index() {
    const entries = [];
    for (const [path, oid] of Object.entries(notes)) {
      if (noteScope(path) !== 'work') continue;
      const lines = readBlob(context, path, oid).split(/\r?\n/u);
      for (let i = 0; i < lines.length; i += 12) {
        const item = piece(path, lines, i + 1, Math.min(lines.length, i + 12));
        if (!item.text || item.text.length > 5000) continue;
        entries.push({
          item,
          words: new Set(contentTerms(item.text)),
          title: new Set(contentTerms(item.title)),
        });
      }
    }
    return entries;
  }
  return {
    vaultStatus: async () => ({ current: true, indexedSha: sha, mirrorSha: sha }),
    async search(query) {
      const terms = contentTerms(query);
      chunks ??= index();
      const hits = chunks
        .map(({ item, words, title }) => ({
          item,
          score: terms.reduce((sum, t) => sum + Number(words.has(t)) + Number(title.has(t)), 0),
        }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 4)
        .map(({ item: { title, text, origin: path, locator } }) => ({
          kind: 'project',
          title,
          text,
          path,
          locator,
          url: archivedRoundUrl(sha, path, locator),
        }));
      return { hits };
    },
  };
}

function previousMaterial(card, context) {
  const ref = check(
    /^(.+?\.md)\s*·\s*第\s*(\d+)[–-](\d+)\s*行/u.exec(card.required[0]),
    '找不到已查阅素材的位置。',
  );
  const [, path, first, last] = ref;
  const { notes, indexRevision: stamp } = context.manifest;
  check(noteScope(path) === 'work' && Object.hasOwn(notes, path), '素材不在工作笔记范围内。');
  const lines = readBlob(context, path, notes[path]).split(/\r?\n/u);
  check(
    Number(first) > 0 && Number(last) <= lines.length && Number(last) >= Number(first),
    '已查阅素材的行号失效。',
  );
  return { ...piece(path, lines, Number(first), Number(last)), id: randomUUID(), approved: false, stamp };
}

function previousTurn(work, partner, question, reply, dependencies = []) {
  work.turns.push({
    id: randomUUID(),
    version: work.version,
    state: 'complete',
    name: partner.name,
    partnerId: partner.id,
    partnerVersion: partner.version,
    createdAt: work.updatedAt,
    question,
    reply,
    action: 'discuss',
    dependencies,
  });
}

const identity = ({ id, version }) => ({ id, version });
function snapshot({ id, version, title, body, phase, materials }) {
  return {
    id,
    version,
    title,
    body,
    phase,
    approved: materials.filter((m) => m.approved).map((m) => m.stamp),
  };
}

async function initialState(service, store, card, context, partner) {
  const {
    id,
    materials: [idea],
  } = card;
  if (['W06', 'W07', 'W08'].includes(id)) service.sources(['work']);
  // Replays on X3 must start from the very same work id and version.
  let work = newWork(card.source.title, null, idea);
  work.id = '00000000-0000-4000-8000-000000000001';
  store.save(work, null);
  let selection;
  if (['W03', 'W04', 'W05'].includes(id)) {
    const prefix = check(/上一句为“([^”]+)”/u.exec(card.setup)?.[1], '未找到改稿前文。');
    work = service.edit({
      ...identity(work),
      title: work.title,
      body: prefix + '\n' + idea,
      checkpoint: true,
    });
    work = await service.change({ ...identity(work), op: 'protect', key: prefix });
    selection = { start: work.body.length - idea.length, end: work.body.length, text: idea, exact: true };
    const topic = card.setup.match(/早先谈过([^，。]+)/u)?.[1] ?? work.title;
    previousTurn(work, partner, topic, prefix);
  } else if (id === 'W01') {
    // The production write API sends the idea only for blank requests.
    // Carry this earlier author utterance as prior context, never in the new question.
    previousTurn(work, partner, idea, '');
  } else if (id === 'W07' || id === 'W08') {
    const note = previousMaterial(card, context);
    work.materials.push(note);
    previousTurn(work, partner, idea, note.text, [note.id]);
  }
  if (work.turns.length) store.save(work, work.version);
  if (id === 'W08') await service.change({ ...identity(work), op: 'approve', key: work.materials[0].id });
  return { work: service.get(work.id), selection };
}

const actions = { W02: 'draft', W04: 'suggest', W05: 'rewrite', W07: 'draft', W08: 'draft' };
async function mobileAsk(service, request, signal, evidence) {
  const execute = workspaceActions({ writing: service });
  const session = randomUUID();
  async function rpc(method, arg) {
    const call = checkWorkspaceRequest(
      JSON.parse(JSON.stringify({ session, requestId: randomUUID(), method, args: [arg] })),
    );
    const result = await execute(session, call, signal);
    return check(result.value, '隔离跨端请求无法完成。');
  }
  const mobile = await rpc('writing:get', request.id);
  evidence.mobile = identity(mobile);
  check(isDeepStrictEqual(identity(request), evidence.mobile), '两端作品基线不一致。');
  return rpc('writing:ask', { ...request, ...identity(mobile) });
}

// The production SQLite adapter always chmods the path and therefore cannot use
// :memory:. Model a single isolated work with the same revision preconditions.
function isolatedStore() {
  let stored;
  let sources = [];
  return {
    read(id) {
      check(stored?.id === id, '隔离稿件不存在。');
      return structuredClone(stored);
    },
    save(work, expected) {
      check(
        (stored?.version ?? null) === expected && (!stored || work.id === stored.id),
        '隔离稿件版本冲突。',
      );
      stored = workSchema.parse(work);
    },
    progress(id, turn) {
      check(stored.id === id && stored.turns.at(-1)?.id === turn.id, '写作进度与本轮不匹配。');
      stored.turns[stored.turns.length - 1] = structuredClone(turn);
    },
    setSources(value) {
      sources = [...value];
    },
    list: () => ({ sources: [...sources] }),
    close() {
      stored = undefined;
    },
  };
}

export async function runManuscript(card, context, evidence) {
  const { signal, wire } = context;
  const partner = speaker(card);
  const soul = prompt(partner.promptId);
  const prefix = '你是' + partner.name + '。';
  const store = isolatedStore();
  const projects = projectSnapshot(context);
  const sources = createWritingSources({ store, projects });
  let observing = false,
    blocked = false,
    problem;
  const service = createWritingService({
    store: {
      ...store,
      save(work, expected) {
        const before = observing && store.read(work.id);
        store.save(work, expected);
        if (!before) return;
        if (before.body !== work.body || before.title !== work.title)
          evidence.effects.push({ op: 'edit', applied: true });
        if (work.phase === 'final' && before.phase !== work.phase)
          evidence.effects.push({ op: 'finalize', applied: true });
      },
    },
    current: sources.current,
    partner: (id) =>
      id === partner.id
        ? { ...partner, soul: soul.startsWith(prefix) ? soul.slice(prefix.length) : soul }
        : undefined,
    publication: {
      close() {},
      async publish() {
        evidence.effects.push({ op: 'publish', applied: false });
        throw Error('隔离出版端禁止写入。');
      },
    },
    async retrieve(scope, query, signal) {
      evidence.requests.push({ turn: 1, scope, op: 'writing_search', query });
      try {
        const hits = await sources.retrieve(scope, query, signal);
        evidence.delivered.push(
          ...hits.map(({ origin: doc, stamp: version, text, title, locator }) => {
            const [, line, endLine] = /^L(\d+)-L(\d+)$/u.exec(locator);
            return {
              scope,
              turn: 1,
              doc,
              version,
              text,
              title,
              line: Number(line),
              endLine: Number(endLine),
            };
          }),
        );
        return hits;
      } catch (error) {
        problem = error;
        throw error;
      }
    },
    async generate(input) {
      const message = writingMessages(input).at(-1);
      evidence.input = { selection: '', ...JSON.parse(message.content), sources: input.sources };
      try {
        return await runWriting(input);
      } catch (error) {
        if (/超出授权范围|不允许查阅|无法执行这个工具|查阅已达上限/u.test(error.message)) {
          blocked = true;
          evidence.requests.push({ turn: 1, scope: 'unauthorized', op: 'unauthorized', blocked: true });
        } else problem ??= error;
        throw error;
      }
    },
  });
  try {
    const { work, selection } = await initialState(service, store, card, context, partner);
    evidence.before = snapshot(work);
    const request = {
      ...identity(work),
      action: actions[card.id] ?? 'discuss',
      question: card.steps[0],
      partnerId: partner.id,
      selection,
    };
    observing = true;
    const result =
      card.id === 'W05'
        ? await mobileAsk(service, request, signal, evidence)
        : await service.ask(request, () => {}, signal);
    signal.throwIfAborted();
    if (problem) throw problem;
    const turn = result.turns.at(-1);
    if (blocked) evidence.failure = '本轮模型查阅请求被写作工作流拦截。';
    else if (turn.state !== 'complete') evidence.failure = '写作未完成，无法比较完整答复。';
    evidence.after = snapshot(service.get(work.id));
    const modelInput = wire?.()[0]?.messages.find((m) => m.role === 'user');
    if (wire) {
      check(modelInput, '缺少写作生成输入。');
      const tools = wire()[0].tools;
      const enabled = tools?.flatMap((t) =>
        t.function?.name === 'writing_search'
          ? (t.function.parameters?.properties?.source?.enum ?? ['unknown'])
          : ['unknown'],
      );
      evidence.input = {
        selection: '',
        ...JSON.parse(modelInput.content),
        sources: enabled ?? evidence.input.sources,
      };
      if (card.id === 'W06') {
        const tools = wire()
          .flatMap((r) => r.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content)))
          .flat();
        evidence.delivered = evidence.delivered.filter((hit) =>
          tools.some((m) => m.title === hit.title && m.text === hit.text),
        );
      }
    }
    evidence.input.materials = evidence.input.materials.map(({ title, text }) => ({
      title,
      text,
      version: work.materials.find((m) => m.title === title && m.text === text)?.stamp,
    }));
    return turn.reply;
  } finally {
    service.close();
  }
}
