import { randomUUID } from 'node:crypto';
import { containsSelection, sameOrigin, sameSelection, destination } from '../domain/highlights.ts';
import {
  highlightCommand,
  submitted,
  type Draft,
  type HighlightData,
  type Mark,
  type Reference,
  type Highlights,
} from './highlight-input.ts';

type CheckBook = {
  (document: string): Promise<unknown>;
  allowed?(documents: string[]): Promise<Set<string>>;
};
interface Thread {
  document?: string;
  id: string;
  title: string;
  route: string;
  workId?: string;
  legacy?: boolean;
  isolated?: boolean;
  private?: boolean;
  updatedAt: string;
  turns: {
    id: string;
    question: string;
    reply: string;
    createdAt: string;
    state: string;
    refs: Reference[];
  }[];
}
interface Ports {
  transaction<T>(operation: (data: HighlightData) => Promise<T>, write?: boolean): Promise<T>;
  threads(): Promise<Thread[]>;
  validate(mark: Mark | Reference): Promise<void>;
  available(mark: Reference | Mark): Promise<boolean>;
  remove(id: string): Promise<void>;
  send(
    draft: Draft,
    input: Highlights,
    route: ReturnType<typeof destination>,
    signal: AbortSignal,
    checkBook?: CheckBook,
  ): Promise<string>;
}
function selected(data: HighlightData, id: string) {
  const mark = data.marks.find((m) => m.id === id);
  if (!mark || mark.thoughtOnly) throw Error('划线已变化，请重新选择。');
  return mark;
}
function resolve(data: HighlightData, draft: Draft, previous?: Draft) {
  return draft.refs.map((r) => {
    const mark = selected(data, r.markId);
    const { kind, sourceId, title, author, turnId, version, id, thought } = mark;
    const pinned = previous?.snapshots?.find((s) => s.markId === r.markId);
    const parts = r.parts ?? pinned?.parts ?? mark.parts;
    if (!containsSelection(mark.parts, parts) && !(pinned && containsSelection(pinned.parts, parts)))
      throw Error('本次引用已超出原划线，请重新核对。');
    return {
      markId: id,
      kind,
      sourceId,
      title,
      author,
      turnId,
      version,
      commit: pinned?.commit ?? mark.commit,
      locator: pinned?.locator ?? mark.locator,
      parts,
      ...(r.withThought && (pinned?.thought || thought) ? { thought: pinned?.thought ?? thought } : {}),
    };
  });
}
function remove(data: HighlightData, ids: Set<string>, keep: boolean) {
  const thoughts: Mark[] = [];
  data.marks = data.marks.filter((m) => {
    if (!ids.has(m.id)) return true;
    if (data.drafts.some((d) => d.refs.some((r) => r.markId === m.id))) {
      if (keep && m.thought && !m.retired)
        thoughts.push({ ...m, id: randomUUID(), originMark: m.id, thoughtOnly: true, parts: [] });
      m.retired = true;
      return true;
    }
    if (!keep || !m.thought?.trim()) return false;
    m.thoughtOnly = true;
    m.parts = [];
    return true;
  });
  data.marks.push(...thoughts);
}

export function createHighlights(ports: Ports) {
  const active = new Map<string, { controller: AbortController; owner: string }>();
  // Resolve live references afresh. An old snapshot can never confer access.
  async function read(checkBook?: CheckBook) {
    const data = await ports.transaction(async (d) => d, false);
    const all = await ports.threads();
    // Paired access to older reading threads remains limited to the verified
    // shared catalogue. Personal highlights remain distinct from book grants.
    const hidden = new Set<string>();
    if (checkBook) {
      const books = [...new Set(all.flatMap((t) => (t.document ? [t.document] : [])))];
      const allowed = books.length && checkBook.allowed ? await checkBook.allowed(books) : undefined;
      for (const document of books) {
        if (allowed) {
          if (!allowed.has(document)) hidden.add(document);
          continue;
        }
        try {
          await checkBook(document);
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'forbidden') hidden.add(document);
          else throw error;
        }
      }
    }
    const threads = all.filter((t) => !t.document || !hidden.has(t.document));
    const marks = await Promise.all(
      data.marks.map(async (m) =>
        (await ports.available(m))
          ? m
          : { ...m, unavailable: true, parts: [], thought: undefined, title: '来源不可用' },
      ),
    );
    const blocked = new Set(marks.filter((m) => 'unavailable' in m).map((m) => m.id));
    const drafts = data.drafts.map(({ snapshots, following: _following, ...d }) => ({
      ...d,
      refs: d.refs.map((r) => {
        if (blocked.has(r.markId)) return { markId: r.markId };
        const saved = snapshots?.find((s) => s.markId === r.markId);
        return {
          ...r,
          ...(saved && !sameSelection(saved.parts, selected(data, r.markId).parts) && { parts: saved.parts }),
          ...(saved?.thought && { pinnedThought: saved.thought }),
          ...(saved?.locator && { pinnedLocator: saved.locator, pinnedCommit: saved.commit }),
        };
      }),
    }));
    return { colors: data.colors, marks, drafts, threads };
  }
  async function change(raw: unknown, owner = 'desktop', checkBook?: CheckBook) {
    const parsed = highlightCommand.safeParse(raw);
    if (!parsed.success) throw Error('请核对划线内容、颜色或问题范围。');
    const action = parsed.data;
    const savedId = await ports.transaction(async (data) => {
      const now = new Date().toISOString();
      function color(id: string) {
        if (!data.colors.some((c) => c.id === id)) throw Error('找不到所选颜色。');
      }
      switch (action.type) {
        case 'color': {
          const input = action.color;
          if (!input.name) throw Error('请为颜色命名。');
          const old = data.colors.find((c) => c.id === input.id);
          if (old) Object.assign(old, input);
          else data.colors.push(input);
          return input.id;
        }
        case 'mark': {
          const input = action.mark;
          color(input.color);
          const old = input.id && data.marks.find((m) => m.id === input.id);
          if (old && !sameOrigin(old, input)) throw Error('划线与原文不一致。');
          const duplicate = data.marks.find(
            (m) => !m.retired && sameOrigin(m, input) && sameSelection(m.parts, input.parts),
          );
          if (duplicate && duplicate.id !== input.id) return duplicate.id;
          const mark: Mark = {
            ...input,
            id: input.id ?? randomUUID(),
            createdAt: old ? old.createdAt : now,
            updatedAt: now,
            ...(old && old.commit ? { commit: old.commit, locator: old.locator } : {}),
            ...(old && old.detached ? { detached: true } : {}),
          };
          if (
            !old ||
            old.thoughtOnly ||
            !containsSelection(old.parts, input.parts) ||
            (old.commit && !sameSelection(old.parts, input.parts))
          )
            await ports.validate(mark);
          if (!(await ports.available(mark))) throw Error('划线来源已失效。');
          if (old) {
            data.marks[data.marks.indexOf(old)] = mark;
            data.marks = data.marks.filter((m) => m.originMark !== mark.id);
          } else data.marks.push(mark);
          return mark.id;
        }
        case 'paint':
          color(action.color);
          for (const id of action.ids)
            Object.assign(selected(data, id), { color: action.color, updatedAt: now });
          break;
        case 'remove':
          remove(data, new Set(action.ids), action.keepThought);
          break;
        case 'draft': {
          const input = action.draft;
          const previous = data.drafts.find((d) => d.id === input.id);
          const update = previous && previous.revision === input.revision && !active.has(previous.id);
          const id = update
            ? previous.id
            : input.id && !previous && !input.revision && !data.sent[input.id]
              ? input.id
              : randomUUID();
          const draft: Draft = { ...input, id, revision: update ? previous.revision + 1 : 1, updatedAt: now };
          if (input.route === 'fork' && input.threadId) throw Error('另问需新建一场独立讨论。');
          if (input.route === 'full' && !input.workId) throw Error('请选择要讨论的作品。');
          if (input.id && data.sent[input.id] && !draft.threadId) {
            draft.threadId = data.sent[input.id];
            draft.route = 'auto';
          }
          if (!draft.threadId && previous && input.route === previous.route) {
            if (active.has(previous.id)) draft.following = previous.id;
            else if (previous.following) draft.following = previous.following;
          }
          draft.snapshots = resolve(data, draft, previous);
          for (const ref of draft.snapshots) {
            if (!ref.commit || ref.kind !== 'note') continue;
            const prior =
              previous?.snapshots?.find((s) => s.markId === ref.markId) ?? selected(data, ref.markId);
            if (!sameSelection(prior.parts, ref.parts)) await ports.validate(ref);
          }
          if (update) data.drafts[data.drafts.indexOf(previous)] = draft;
          else data.drafts.push(draft);
          return id;
        }
        case 'discard': {
          const index = data.drafts.findIndex((d) => d.id === action.id && d.revision === action.revision);
          if (index < 0 || active.has(action.id)) throw Error('问题已变化，请重新打开。');
          data.drafts.splice(index, 1);
          break;
        }
        case 'cancel': {
          const job = active.get(action.id);
          if (job?.owner === owner) job.controller.abort();
          break;
        }
        case 'deleteThread': {
          const item = (await ports.threads()).find((t) => t.id === action.id);
          if (!item || item.legacy) throw Error('请从原讨论核对删除范围。');
          await ports.remove(item.id);
          for (const d of data.drafts)
            if (d.threadId === item.id) {
              delete d.threadId;
              d.route = 'independent';
              d.revision++;
            }
          break;
        }
      }
    });
    return { ...(await read(checkBook)), savedId };
  }
  async function ask(raw: unknown, owner = 'desktop', signal?: AbortSignal, checkBook?: CheckBook) {
    const input = submitted.safeParse(raw);
    if (!input.success) throw Error('请选择已保存的问题。');
    const { id, revision } = input.data;
    if (active.has(id)) throw Error('正在发送，请勿重复提问。');
    const controller = new AbortController();
    active.set(id, { controller, owner });
    try {
      const { draft, refs } = await ports.transaction(async (data) => {
        const draft = data.drafts.find((d) => d.id === id);
        if (!draft || draft.revision !== revision) throw Error('问题已发送或已变化，请重新核对。');
        if (draft.following && active.has(draft.following))
          throw Error('上一份问题正在发送，请稍后核对追问。');
        if (!draft.question.trim()) throw Error('请写下想讨论的问题。');
        const refs = draft.snapshots ?? resolve(data, draft);
        if (Buffer.byteLength(JSON.stringify(refs)) > 24000)
          throw Error('引用过长，请裁剪或分批讨论。原划线已保留。');
        for (const r of refs) if (!(await ports.available(r))) throw Error('引用已失效，请移除后重试。');
        return { draft, refs };
      }, false);
      const sentId = await ports.send(
        draft,
        { draftId: id, refs, scope: draft.scope },
        destination(draft.route, refs),
        signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        checkBook,
      );
      await ports.transaction(async (data) => {
        data.sent[id] = sentId;
        data.drafts = data.drafts.filter((d) => d.id !== id || d.revision !== revision);
        for (const pending of data.drafts) {
          if (pending.following !== id) continue;
          delete pending.following;
          pending.threadId = sentId;
          pending.route = 'auto';
          pending.updatedAt = new Date().toISOString();
          pending.revision++;
        }
      });
      return { ...(await read(checkBook)), sentId };
    } finally {
      active.delete(id);
    }
  }
  function detach(sourceId: string, keep: boolean) {
    return ports.transaction(async (data) => {
      const matches = data.marks.filter((m) => m.kind === 'book' && m.sourceId === sourceId);
      for (const m of matches) m.detached = true;
      if (!keep) remove(data, new Set(matches.map((m) => m.id)), true);
    });
  }
  function restore(sourceId: string) {
    return ports.transaction(async (data) => {
      for (const m of data.marks) if (m.kind === 'book' && m.sourceId === sourceId) delete m.detached;
    });
  }
  return { read, change, ask, detach, restore };
}
