import { referenceText } from '../domain/highlights.ts';
import type { Highlights, Reference } from './highlight-input.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { requireCurrent, requireEditable, validAnchor, replaceSelection } from '../domain/writing.ts';
import type { WritingPorts } from './writing-ports.ts';
import {
  type askInput,
  type Material,
  type Work,
  type Turn,
  validated,
  excerptSchema,
} from './writing-input.ts';
import { writingScope } from '../domain/writing-scope.ts';
import { editWork, applyTurn } from './writing-edits.ts';

export type Update = (event: { turnId: string; name: string; state: Turn['state']; reply: string }) => void;
type Request = z.infer<typeof askInput>;

function checkRequest(work: Work, request: Request, partnerVersion: number) {
  const { version, action, selection, question, retryOf, partnerId } = request;
  requireCurrent(work, version);
  if (action !== 'discuss') requireEditable(work);
  if (action === 'draft' && (work.body.trim() || selection)) throw Error('请在尚无正文的作品中生成初稿。');
  if (action === 'discuss' && !question.trim()) throw Error('请写下想讨论的内容。');
  if (selection && (!selection.text.trim() || !validAnchor(work.body, selection)))
    throw Error('选文已变化，请重新划选。');
  if (action === 'suggest' && !selection) throw Error('请先划选需要建议的文字。');
  if (action === 'rewrite') replaceSelection(work, selection, '…', work.protectedText);
  if (retryOf) {
    const old = work.turns.find((t) => t.id === retryOf);
    if (
      !old ||
      old.state === 'streaming' ||
      old.state === 'complete' ||
      old.version !== version ||
      old.partnerId !== partnerId ||
      old.partnerVersion !== partnerVersion ||
      old.action !== action ||
      old.question !== question ||
      !isDeepStrictEqual(selection, old.selection)
    )
      throw Error('原请求已失效，请重新发起。');
  }
}

export async function confirmMaterials(ports: WritingPorts, materials: Material[]) {
  if (!materials.length) return;
  const checks = await ports.current(materials);
  if (materials.some((_, i) => checks[i] !== true)) throw Error('材料或查阅权限已经变化，请重新核对。');
}

export async function generateTurn(
  ports: WritingPorts,
  request: Request,
  signal: AbortSignal,
  update: Update,
  closed: () => boolean,
  personal?: Highlights,
) {
  const { store } = ports;
  const { id, version, partnerId, action, question, selection } = request;
  const work = store.read(id);
  const partner = ports.partner(partnerId);
  if (!partner) throw Error('请选择可用的写作伙伴。');
  checkRequest(work, request, partner.version);
  const discuss = action === 'discuss';
  const seed = !work.body && !question.trim() ? work.idea.trim() : '';
  const { sources: allowed, selectionOnly: askedOnly } = writingScope(
    question.trim() || seed,
    work.turns.map((t) => t.question),
    store.list().sources,
  );
  personal ??= work.turns.find((t) => t.id === request.retryOf)?.personalHighlights;
  const selectionOnly = askedOnly || personal?.scope === 'only';
  const restricted = selectionOnly || personal?.scope === 'selection';
  if (personal && !ports.highlightAccess) throw Error('个人划线服务不可用。');
  if (personal) await ports.highlightAccess?.verify(personal.refs);
  const checksNeeded: Reference[] = [...(personal?.refs ?? [])];
  if (askedOnly && !selection && !personal?.refs.length) throw Error('请先划选要讨论的文字。');
  // A selection normally brings a short passage for context. A selection-only request sends no surroundings.
  const body =
    restricted || (selection && !selection.exact)
      ? ''
      : selection
        ? work.body.slice(Math.max(0, selection.start - 2000), selection.end + 2000)
        : work.body;
  if (body.length > 64000) throw Error('本次正文过长，请划选较短的段落再讨论。');
  const sources = discuss && !restricted ? allowed : [];
  const turn: Turn = {
    ...request,
    ...(personal && { personalHighlights: personal }),
    id: randomUUID(),
    name: partner.name,
    partnerVersion: partner.version,
    createdAt: new Date().toISOString(),
    reply: '',
    state: 'streaming',
    dependencies: [],
  };
  const notify = () => update({ turnId: turn.id, state: turn.state, reply: turn.reply, name: turn.name });
  work.turns.push(turn);
  work.updatedAt = turn.createdAt;
  store.save(work, version);
  const used = new Map<string, Material>();
  function include(item: Material) {
    if (!used.has(item.id)) {
      used.set(item.id, item);
      turn.dependencies.push(item.id);
    }
  }
  async function validate() {
    signal.throwIfAborted();
    if (checksNeeded.length) await ports.highlightAccess?.verify(checksNeeded);
    await confirmMaterials(ports, [...used.values()]);
    signal.throwIfAborted();
  }
  try {
    notify();
    signal.throwIfAborted();
    const considered = work.materials.filter((m) => allowed.includes(m.source) && (discuss || m.approved));
    const checks = considered.length ? await ports.current(considered) : [];
    signal.throwIfAborted();
    const stale = new Set(considered.filter((_, i) => checks[i] !== true));
    work.materials = work.materials.filter((m) => !stale.has(m));
    const eligible = considered.filter((m) => !stale.has(m));
    if (!discuss && stale.size) {
      turn.error = '获准素材已经变化，请核对剩余材料后重试。';
      throw Error(turn.error);
    }
    if (!discuss && eligible.reduce((n, m) => n + m.title.length + m.text.length, 0) > 24000) {
      turn.error = '入稿材料过多，请减少所选材料后重试。';
      throw Error(turn.error);
    }
    const available = new Map(eligible.map((m) => [m.id, m]));
    // Include a previous exchange only if every source that informed it remains permitted.
    const prior: Turn[] = [];
    let remaining = 16000;
    if (!selectionOnly) {
      const permitted = new Set(
        discuss && ports.highlightAccess
          ? await ports.highlightAccess.allowedHistory(work.turns.slice(0, -1))
          : [],
      );
      for (let index = work.turns.length - 2; index >= 0 && prior.length < 16; index--) {
        const t = work.turns[index];
        if (
          t.state !== 'complete' ||
          t.rejected ||
          t.action === 'draft' ||
          !t.dependencies.every((key) => available.has(key))
        )
          continue;
        if (t.personalHighlights) {
          // Quoted material is for discussion only, never implicit approval for drafting.
          if (!ports.highlightAccess || !permitted.has(t)) continue;
          await ports.highlightAccess.verify(t.personalHighlights.refs);
          checksNeeded.push(...t.personalHighlights.refs);
          remaining -= t.personalHighlights.refs.reduce((n, r) => n + referenceText(r).length, 0);
        }
        remaining -= t.question.length + t.reply.length + (t.selection?.text.length ?? 0);
        if (remaining < 0) break;
        prior.unshift(t);
      }
    }
    // An ordinary follow-up can paraphrase a private reply. Carry its
    // dependencies even if this turn has no new highlights of its own.
    const previous = prior.filter((t) => t.personalHighlights).map((t) => t.id);
    if (previous.length || personal) {
      turn.personalHighlights = {
        ...(personal ?? { refs: [], draftId: randomUUID(), scope: 'normal' }),
        prior: previous,
      };
    }
    const history = prior.map((t) => {
      for (const key of t.dependencies) {
        const item = available.get(key);
        if (item) include(item);
      }
      return {
        question: t.personalHighlights
          ? [...t.personalHighlights.refs.map((r) => referenceText(r)), t.question].join('\n')
          : t.selection
            ? t.selection.text + '\n' + t.question
            : t.question,
        reply: t.reply,
        name: t.name,
      };
    });
    const materials = discuss
      ? []
      : eligible.map((item) => {
          include(item);
          return { title: item.title, text: item.text };
        });
    if (action === 'draft' && !prior.length && !question.trim() && !seed.trim())
      throw Error('缺少写作意图。');
    let searchBudget = 24000;
    const result = await ports.generate({
      action,
      question: question.trim() || (!prior.length ? seed : ''),
      title: restricted ? '' : work.title,
      body,
      selection: personal
        ? personal.refs.map((r) => referenceText(r, selectionOnly)).join('\n')
        : selection?.text,
      partner: { name: partner.name, soul: partner.soul },
      history,
      materials,
      sources,
      signal,
      validate,
      async search(source, query) {
        signal.throwIfAborted();
        if (!sources.includes(source) || !query.trim()) throw Error('本轮不允许查阅该来源。');
        if (searchBudget <= 0) return [];
        const matches = await ports.retrieve(source, query, signal);
        signal.throwIfAborted();
        return matches.slice(0, 4).flatMap((value) => {
          const data = validated(excerptSchema, value);
          if (data.source !== source) throw Error('资料来源不符。');
          const length = data.title.length + data.text.length;
          if (length > searchBudget) return [];
          searchBudget -= length;
          let item = work.materials.find(
            (m) =>
              m.source === source &&
              m.origin === data.origin &&
              m.stamp === data.stamp &&
              m.locator === data.locator &&
              m.title === data.title &&
              m.text === data.text,
          );
          if (!item) {
            item = { ...data, id: randomUUID(), approved: false };
            work.materials.push(item);
          }
          include(item);
          return [{ title: item.title, text: item.text }];
        });
      },
      async onText(delta) {
        signal.throwIfAborted();
        if (turn.reply.length + delta.length > 500000) throw Error('生成文字过长。');
        turn.reply += delta;
        store.progress(id, turn);
        notify();
      },
    });
    await validate();
    if (!result.text.trim() || result.text.length > 500000) throw Error('未能取得可用的正文。');
    turn.reply = result.text;
    turn.state = result.truncated ? 'truncated' : 'complete';
    if (result.truncated) turn.error = '达到生成上限，已保留收到的文字，正文未改变。';
    else if (action === 'draft') editWork(work, work.title, turn.reply, true);
    else if (action === 'rewrite') applyTurn(work, turn);
  } catch (error) {
    if (closed()) throw Error('写作区正在关闭。', { cause: error });
    turn.state = signal.aborted && signal.reason?.name !== 'TimeoutError' ? 'cancelled' : 'failed';
    turn.error ??=
      turn.state === 'cancelled'
        ? '生成已停止。'
        : signal.aborted
          ? '生成超时，已保留收到的文字。'
          : '本次生成未完成，请检查模型设置、查阅权限或稍后重试。';
    if (signal.aborted) {
      // Revocation may have purged materials while this request was in flight.
      work.materials = store.read(id).materials;
    }
  }
  work.updatedAt = new Date().toISOString();
  store.save(work, version);
  notify();
  return work;
}
