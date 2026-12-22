import { JSDOM } from 'jsdom';
import MarkdownIt from 'markdown-it';
import { personalHighlights } from '../infrastructure/highlights.ts';
import { createHighlights } from '../application/highlights.ts';
import { highlightEnvelope } from '../application/highlight-input.ts';
import { locateNote } from './highlight-note.js';

// A document-less discussion has no book to open. Never resolve this sentinel
// as a library file or promote the first quotation to a whole-book grant.
const virtual = '0'.repeat(64);
const markdown = new MarkdownIt();
const fold = (s) => s.normalize('NFKC').replace(/\s+/gu, '');
function bookText(item, body) {
  if (item.kind !== 'web') return body.text;
  const root = JSDOM.fragment(body.html);
  const heading = root.querySelector('h1,h2');
  if (heading?.textContent.trim() === item.title) heading.remove();
  return root.textContent;
}
function checkParts(mark, body, item) {
  const text = bookText(item, body);
  for (const part of mark.parts) {
    const original =
      part.page && item.kind === 'pdf'
        ? body.pages?.[part.page - 1]
        : !part.page && item.kind !== 'pdf'
          ? text
          : undefined;
    if (
      typeof original !== 'string' ||
      part.end > original.length ||
      fold(original.slice(part.start, part.end)) !== fold(part.text)
    )
      throw Error('选区与原文不一致，请重新选择。');
  }
}
function checkText(mark, original) {
  if (typeof original !== 'string') throw Error('划线来源不可用。');
  // Preview offsets exclude Markdown delimiters and link destinations.
  const raw = fold(original);
  if (mark.parts.every((p) => raw.includes(fold(p.text)))) return;
  const visible = fold(JSDOM.fragment(markdown.render(original)).textContent);
  if (mark.parts.some((p) => !visible.includes(fold(p.text)))) throw Error('未能核对划线原文。');
}
export function sourceAccess({ sync, store, library, vault, reflections, getWriting, chapterStudy }) {
  const hasBook = async (id) => {
    if (id === virtual) return false;
    try {
      await library.info(id);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  };
  function workOf(id) {
    const writing = getWriting();
    if (!writing?.list().works.some((w) => w.id === id)) return;
    return writing.get(id);
  }
  async function speech(r, seen = new Set()) {
    if (r.kind === 'reply' && /^chapter:[a-f0-9]{64}$/u.test(r.sourceId)) {
      const match = /^(summary|points):(\d+)$/u.exec(r.turnId);
      if (!match) return;
      const entry = chapterStudy.ready(r.sourceId.slice(8)).find((c) => c.key === r.version);
      return entry?.[match[1]]?.[Number(match[2])]?.text;
    }
    if (!/^[a-f0-9-]{36}$/u.test(r.sourceId)) return;
    const key = r.sourceId + '/' + r.turnId;
    if (seen.has(key) || seen.size > 64) return;
    const next = new Set(seen).add(key);

    const work = workOf(r.sourceId);
    const session =
      work ||
      ((await store.wasRemoved(r.sourceId))
        ? undefined
        : await store.read(r.sourceId).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
          }));
    const turn = session?.turns.find((t) => t.id === r.turnId);
    if (!turn || turn.state === 'streaming') return;
    if (r.kind === 'mine') return turn.question;
    if (
      turn.personalHighlights &&
      !(await allowedHistory(session.turns.slice(0, session.turns.indexOf(turn) + 1), next)).includes(turn)
    )
      return;
    if (r.version && turn.speeches?.length) return turn.speeches.find((s) => s.id === r.version)?.text;
    return turn.reply;
  }
  function review(id) {
    return reflections.snapshot().reviews.find((r) => r.id === id && !r.invalid?.length);
  }
  function research(r) {
    const state = reflections.snapshot();
    const project = state.research?.find((item) => item.questionId === r.sourceId);
    const edition = project?.editions.find((e) => e.reviewId === r.version);
    if (!edition || !state.questions.some((q) => q.id === project.questionId && !q.invalid.length)) return;
    if (edition.reviewId && !review(edition.reviewId)) return;
    return edition;
  }
  function workVersion(r) {
    const work = workOf(r.sourceId);
    if (!work) return;
    return !r.version || String(work.version) === r.version
      ? work
      : work.revisions.find((d) => String(d.version) === r.version);
  }
  function viewpoint(r) {
    return sync.viewpoints().find((v) => v.id === r.sourceId && !sync.isDiscussionDeleted(v.sessionId));
  }
  async function available(r, seen = new Set()) {
    switch (r.kind) {
      case 'book':
        return true; // a retained personal excerpt survives ordinary shelf removal
      case 'work':
        return !!workVersion(r);
      case 'mine':
      case 'reply':
        return typeof (await speech(r, seen)) === 'string';
      case 'note': {
        const row = vault.noteForHighlight(r.sourceId);
        return !!row && row.oid === r.version && !sync.withdrawnPaths([r.sourceId]).length;
      }
      case 'review':
        return !!review(r.sourceId);
      case 'viewpoint':
        return !!viewpoint(r);
      case 'research':
        return !!research(r);
      default:
        return false;
    }
  }
  async function verify(refs) {
    for (const r of refs) if (!(await available(r))) throw Error('所选材料已失效，请重新核对。');
  }
  async function allowedHistory(history, seen = new Set()) {
    const allowed = [];
    const revoked = new Set();
    for (const turn of history) {
      if (!turn.personalHighlights) {
        allowed.push(turn);
        continue;
      }
      const { refs, prior } = highlightEnvelope.parse(turn.personalHighlights);
      if (
        prior?.some((id) => revoked.has(id)) ||
        !(await Promise.all(refs.map((r) => available(r, seen)))).every(Boolean)
      ) {
        revoked.add(turn.id);
        continue;
      }
      allowed.push(turn);
    }
    return allowed;
  }
  async function validate(mark) {
    if ((mark.kind === 'mine' || mark.kind === 'reply') && !mark.turnId) throw Error('缺少发言位置。');
    switch (mark.kind) {
      case 'book': {
        if (!/^[0-9a-f]{64}$/u.test(mark.sourceId)) throw Error('未能核对书籍。');
        const { item, body } = await library.text(mark.sourceId);
        checkParts(mark, body, item);
        mark.title = item.title;
        break;
      }
      case 'work':
        checkText(mark, workVersion(mark)?.body);
        break;
      case 'note': {
        const row = vault.noteForHighlight(mark.sourceId);
        if (!row || row.oid !== mark.version) throw Error('请先打开对应版本的笔记。');
        const location = locateNote(row, mark);
        if (location) Object.assign(mark, { ...location, commit: mark.commit ?? location.commit });
        else checkText(mark, row.raw);
        break;
      }
      case 'mine':
      case 'reply':
        checkText(mark, await speech(mark));
        break;
      case 'viewpoint':
        checkText(mark, viewpoint(mark)?.markdown);
        break;
      case 'review':
        checkText(mark, review(mark.sourceId)?.reply);
        break;
      case 'research': {
        const edition = research(mark);
        if (!edition) throw Error('研究版本已失效。');
        checkText(mark, JSON.stringify(edition) + JSON.stringify(review(mark.version)));
        break;
      }
      default:
        throw Error('请从已核对的原文划线。');
    }
  }
  return { verify, available, hasBook, validate, allowedHistory, workOf };
}

export function highlightService({ home, store, discussions, writing, access, companionSettings, library }) {
  function written() {
    return (writing?.list().works ?? []).map((w) => writing.get(w.id));
  }
  async function threads() {
    const titles = new Map((await library.list()).items.map((b) => [b.id, b.title]));
    const rows = [];
    for (const s of [...(await store.all()), ...written()]) {
      const work = !s.document;
      if (!work && !s.turns.length) continue;
      const title = work ? s.title || '未命名作品' : s.turns[0].question.slice(0, 65) || '讨论';
      const meta = s.highlight;
      const safe = new Set(await access.allowedHistory(s.turns));
      const turns = s.turns.map((t) => ({
        id: t.id,
        state: t.state,
        question: safe.has(t) ? t.question : '引用已失效',
        reply: safe.has(t) ? t.reply : '',
        createdAt: t.createdAt,
        refs: safe.has(t) ? (t.personalHighlights?.refs ?? []) : [],
        author: t.name ?? t.speeches?.[0]?.name,
        speeches: safe.has(t)
          ? t.speeches?.map(({ id, name, text, state }) => ({ id, name, text, state }))
          : undefined,
      }));
      rows.push({
        id: s.id,
        title: safe.has(s.turns[0]) || work ? title : '来源已失效',
        legacy: !meta,
        document: work || meta ? undefined : s.document,
        workId: work ? s.id : meta?.workId,
        route: work ? '全文讨论' : (meta?.route ?? titles.get(s.document) ?? '本书讨论'),
        isolated: !!meta?.isolated,
        private:
          work ||
          s.turns.some(
            (t) =>
              t.personalHighlights?.refs.some((r) => r.kind !== 'book' || r.thought) ||
              (!t.personalHighlights && t.requiresLocalReview),
          ),
        updatedAt: s.updatedAt,
        turns,
      });
    }
    return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async function send(draft, input, route, signal, checkBook) {
    signal.throwIfAborted();
    const partnerId = draft.partnerId || (await companionSettings.read()).defaultId;
    const workId = draft.threadId || (draft.route === 'full' ? draft.workId : undefined);
    const work = workId && access.workOf(workId);
    const existing = [...(await store.all()), ...written()].find((s) =>
      s.turns.some((t) => t.personalHighlights?.draftId === draft.id),
    );
    if (existing) return existing.id;
    if (work) {
      await writing.ask(
        { id: work.id, version: work.version, partnerId, action: 'discuss', question: draft.question },
        () => {},
        signal,
        input,
      );
      return work.id;
    }
    if (draft.route === 'full') throw Error('作品已变化，请重新打开。');
    let id = draft.threadId;
    if (id) {
      if (await store.wasRemoved(id)) throw Error('目标讨论已被删除。');
      const session = await store.read(id);
      if (checkBook && !session.highlight) await checkBook(session.document);
    } else {
      const first = input.refs[0];
      const book =
        first?.kind === 'book' &&
        input.refs.every((r) => r.kind === 'book' && r.sourceId === first.sourceId) &&
        (await access.hasBook(first.sourceId));
      const doc = book ? first.sourceId : virtual;
      const meta = { ...route, virtual: !book };
      const created = await store.create(doc, { scope: 'document', page: null, text: '', scroll: 0 }, meta);
      id = created.id;
    }
    await discussions.ask(
      id,
      draft.question,
      undefined,
      () => {},
      signal,
      { ids: [partnerId], mode: 'independent' },
      input,
    );
    return id;
  }
  return createHighlights({
    ...personalHighlights(home),
    ...access,
    threads,
    send,
    remove: (id) => discussions.remove(id),
  });
}
