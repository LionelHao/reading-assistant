import './ai/observability/bootstrap.ts';
import { randomUUID } from 'node:crypto';
import { noDiscussionTrace, recordModelResult } from './discussion-telemetry.ts';
import { citationNumbers } from '../shared/citations.js';
import { runDiscussion } from './ai/graphs/discussion.ts';

/** 组织选区绑定、持久化流式讨论和按意图检索。 */
export function createDiscussions({
  selectionOnlyDocument,
  library,
  store,
  shelf,
  projects,
  suggestArchive,
  sync,
  chapterStudy,
  portable,
  telemetry,
  useChapterNotes = true,
}) {
  const active = new Map();
  const removing = new Set();

  /** 只有存在的本机资料和真实选区才能发起讨论。 */
  async function create(document, selection) {
    const { item, body } = await library.text(document);
    if (selection?.scope === 'document') {
      if (document === selectionOnlyDocument) throw new Error('试点请从书中的选段或已有讨论开始提问。');
      const saved = (await store.list(document)).find((record) => record.anchor.scope === 'document');
      if (saved) return store.read(saved.id);
      return store.create(document, { scope: 'document', text: '', page: null, scroll: 0 });
    }
    const text = typeof selection?.text === 'string' ? selection.text.trim().slice(0, 4000) : '';
    if (!text) throw new Error('先选中一段原文。');
    const page = item.kind === 'pdf' ? Number(selection.page) : null;
    if (page !== null && (!Number.isInteger(page) || page < 1 || page > body.pages.length)) {
      throw new Error('选区所在的 PDF 页码无效。');
    }
    const scroll = Number(selection.scroll);
    const { start, end } = selection;
    const offsets =
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      start >= 0 &&
      end > start &&
      end - start <= 8000
        ? { start, end }
        : {};
    const highlighted = selection.highlighted === true;
    if (highlighted && offsets.start !== undefined) {
      const existing = (await store.list(document)).find(
        ({ anchor, turns }) =>
          (anchor.highlighted || turns) &&
          anchor.page === page &&
          anchor.start === start &&
          anchor.end === end &&
          anchor.text === text,
      );
      if (existing) return store.read(existing.id);
    }
    return store.create(document, {
      scope: 'selection',
      text,
      page,
      ...(typeof selection.sourcePrefix === 'string' && { sourcePrefix: selection.sourcePrefix.slice(-380) }),
      ...(typeof selection.sourceSuffix === 'string' && {
        sourceSuffix: selection.sourceSuffix.slice(0, 380),
      }),
      scroll: Number.isFinite(scroll) ? Math.max(0, scroll) : 0,
      ...offsets,
      ...(highlighted && { highlighted }),
    });
  }

  /** 把上次进程未完成的回复标记为中断，保留已保存的回复片段。 */
  async function get(id) {
    const session = await store.read(id);
    if (active.has(id) || !session.turns.some((turn) => turn.state === 'streaming')) return session;
    return store.update(id, (current) => {
      if (!active.has(id)) markInterrupted(current);
    });
  }

  /** 恢复上次进程的待完成回复，保留所有已落盘内容。 */
  function markInterrupted(current) {
    for (const turn of current.turns) {
      if (turn.state === 'streaming') turn.state = 'interrupted';
    }
  }

  /** 处理执行中的取消，回复进入可继续追问和重试的持久化状态。 */
  function cancel(id) {
    active.get(id)?.abort();
    return true;
  }

  async function remove(id) {
    if (active.has(id)) throw new Error('请先停止生成，再删除这段讨论。');
    if (removing.has(id)) throw new Error('正在删除这段讨论。');
    removing.add(id);
    try {
      return await sync.removeDiscussion(id);
    } finally {
      removing.delete(id);
    }
  }

  /** 新建授权请求，明确归档结束于哪一轮讨论。 */
  async function propose(id, through) {
    return store.update(id, (current) => {
      if (current.proposal?.state === 'offered') return;
      const recent = through || current.turns.at(-1)?.id;
      const turn = current.turns.find((item) => item.id === recent);
      if (!turn || turn.state === 'streaming') throw new Error('讨论还没有可供保存的回复。');
      current.proposal = { id: randomUUID(), through: recent, state: 'offered' };
    });
  }

  /** 对话快照在点击同意时形成，之后的消息不会进入该任务。 */
  async function respondToProposal(id, proposalId, approved) {
    if (!sync) throw new Error('知识库同步未连接。');
    return store.update(id, (current) => {
      const proposal = current.proposal;
      if (proposal?.id !== proposalId) throw new Error('这项归档提议已更新。');
      if (proposal.state !== 'offered') return;
      if (approved !== true) {
        proposal.state = 'declined';
        return;
      }
      const ending = current.turns.findIndex((turn) => turn.id === proposal.through);
      if (ending < 0) throw new Error('找不到待保存的讨论。');
      const snapshot = {
        sessionId: id,
        through: proposal.through,
        document: current.document,
        anchor: current.anchor,
        turns: current.turns.slice(0, ending + 1),
        approvedAt: new Date().toISOString(),
      };
      const jobId = sync.approve(snapshot);
      delete proposal.project;
      proposal.jobId = jobId;
      proposal.state = 'approved';
    });
  }

  /** 在确定用户消息已保存后开始模型请求，每段回复和引用先存后显。 */
  async function ask(id, prompt, retryOf, send, windowSignal) {
    if (active.has(id)) throw new Error('这段讨论正在生成回复。');
    if (removing.has(id)) throw new Error('正在删除这段讨论。');
    const text = typeof prompt === 'string' ? prompt.trim() : '';
    if (!text || text.length > 12_000) throw new Error('请输入 1 至 12000 个字符的提问。');
    const controller = new AbortController();
    active.set(id, controller);
    const signal = AbortSignal.any([controller.signal, windowSignal]);
    const turn = {
      id: randomUUID(),
      question: text,
      reply: '',
      state: 'streaming',
      sources: [],
      createdAt: new Date().toISOString(),
    };
    const tracing = telemetry?.start(Boolean(retryOf)) ?? noDiscussionTrace;

    function notify(update) {
      try {
        send(update);
      } catch {
        // The window may disappear between the IPC availability check and send.
        // Never demote a committed terminal turn on a delivery failure.
        controller.abort();
      }
    }

    /** 将最新一轮替换写入磁盘，再更新当前窗口。 */
    async function publish() {
      const session = await store.update(id, (current) => {
        const index = current.turns.findIndex((item) => item.id === turn.id);
        if (index >= 0) current.turns[index] = turn;
        else current.turns.push(turn);
      });
      notify({ type: 'turn', turn });
      if (turn.state !== 'streaming') {
        try {
          sync?.enqueueDiscussion?.(session, turn);
        } catch {
          // 本地会话已经保存，启动时会重新补入同步队列。
        }
      }
      return session;
    }

    async function finish(final, title) {
      if (!turn.reply.trim()) throw new Error('模型未返回可显示的回复。');
      turn.state = 'complete';
      if (final.stopReason === 'length') turn.truncated = true;
      const saved = await publish();
      if (!suggestArchive || saved.proposal?.state === 'offered' || signal.aborted) return saved;
      // 额外判断只返回是否提议保存。实际提炼只由受授权的同步任务触发。
      const suggestion = await tracing
        .stage('reading.model', { phase: 'archive_suggestion' }, (span, observeExchange) =>
          suggestArchive(
            { title, question: text, reply: turn.reply },
            signal,
            (result) => recordModelResult(span, result),
            observeExchange,
          ),
        )
        .catch(() => null);
      if (!suggestion || signal.aborted) return saved;
      return propose(id, turn.id).catch(() => saved);
    }

    try {
      let prior = await store.read(id);
      if (prior.turns.some((turn) => turn.state === 'streaming'))
        prior = await store.update(id, markInterrupted);
      if (retryOf) {
        const existing = prior.turns.find(
          (item) => item.id === retryOf && ['failed', 'cancelled', 'interrupted'].includes(item.state),
        );
        if (!existing || existing.question !== text) throw new Error('这条回复已经不能重试。');
        turn.retryOf = existing.id;
      }
      const session = await publish();
      signal.throwIfAborted();
      const { item, body } = await library.text(session.document);
      const final = await runDiscussion({
        item,
        body,
        anchor: session.anchor,
        history: prior.turns,
        selectionOnlyDocument,
        useChapterNotes,
        turn,
        signal,
        tracing,
        publish,
        progress: (message) => notify({ type: 'progress', message }),
        library,
        shelf,
        projects,
        chapterStudy,
        portable,
      });
      if (!final) {
        turn.state = 'complete';
        return await publish();
      }
      return await finish(final, item.title);
    } catch (error) {
      // 参数错误发生在创建消息之前，避免将无效重试写入讨论。
      if (!(await store.read(id)).turns.some((item) => item.id === turn.id)) throw error;
      turn.state = signal.aborted ? 'cancelled' : 'failed';
      if (!signal.aborted) turn.error = error.message || '生成回复失败。';
      return await publish();
    } finally {
      active.delete(id);
      const cited = citationNumbers(turn.reply);
      const resolved = new Set(
        turn.sources.filter((source) => cited.has(source.number)).map((source) => source.number),
      );
      tracing.event('reading.citations', {
        candidateCount: turn.sources.length,
        citedCount: cited.size,
        resolvedCount: resolved.size,
        unresolvedCount: cited.size - resolved.size,
        groupsWithEvidence: turn.bookLookups?.filter((group) => group.sources.length).length ?? 0,
        groupsCited:
          turn.bookLookups?.filter((group) => group.sources.some((number) => cited.has(number))).length ?? 0,
        truncated: Boolean(turn.truncated),
      });
      await tracing.end(
        turn.state === 'streaming' ? 'failed' : turn.state,
        turn.state === 'streaming' ? undefined : { question: text, reply: turn.reply },
      );
    }
  }

  return { create, get, list: store.list, cancel, ask, propose, respondToProposal, remove };
}
