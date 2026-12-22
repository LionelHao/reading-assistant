import './ai/observability/bootstrap.ts';
import { createHash, randomUUID } from 'node:crypto';
import { noDiscussionTrace, recordModelResult } from './discussion-telemetry.ts';
import { citationNumbers } from '../shared/citations.js';
import { fixedReply } from './ai/graphs/companions.ts';
import { runReadingAgent } from './ai/graphs/reading-agent.ts';
import { createReadingMemory } from './application/reading-memory.ts';
import { planRetrievalIntent } from './ai/chains/retrieval-intent.ts';
import { runDiscussion } from './ai/graphs/discussion.ts';
import { bundledCompanions } from './ai/prompts/companions.ts';
import { companionRequest } from './application/companion-input.ts';
import {
  allocateSpeeches,
  checkOffer,
  publicQueryGuards,
  retryTarget,
  rosterForTurn,
  stopSpeech,
} from './domain/companion-turn.ts';
import { canReadWithMemory, turnDependencies, memoryKey } from './domain/agent-history.ts';
import { canReadTurn } from './domain/companion-context.ts';
import { recallIntent } from './domain/discussion-recall.ts';
import { pdfSelection, samePdfRanges } from './domain/pdf-selection.ts';
import {
  isSafePublicQuery,
  maySuggestWeb,
  webSearchIntent,
  webSearchPermission,
} from './domain/web-intent.ts';
import { referenceText } from './domain/highlights.ts';
import { discussionRecord } from './archive-format.js';
import { bindReflection, recallAccess } from './bootstrap/reflection.js';
import { createRecallGate } from './application/discussion-recall.ts';
import { desktopScope, explicitLocalScope, limitsHistory } from './ai/graphs/intent-policy.ts';

/** 组织选区绑定、持久化流式讨论和按意图检索。 */
export function createDiscussions({
  selectionOnlyDocument,
  highlightAccess,
  companionSettings,
  observeParagraph,
  authorizeModelInput,
  planIntent,
  publicWeb,
  library,
  store,
  shelf,
  projects,
  suggestArchive,
  sync,
  chapterStudy,
  portable,
  telemetry,
  reflections,
  useChapterNotes = true,
}) {
  // An explicitly injected planner belongs to the earlier evaluation contract.
  // Normal Mac questions never fall back to it on an error or an empty result.
  const usesReadingAgent = Boolean(companionSettings && !planIntent);
  // Legacy preferences are still used by the separate reflection workflow.
  // Ordinary reading follows the connected device and the reader's words.
  function readableSources() {
    const connected = Boolean(projects?.search && (projects.connected?.() ?? true));
    return {
      current: true,
      shelf: true,
      work: connected,
      viewpoints: connected,
      daily: connected,
      inbox: connected,
    };
  }

  async function resolveCitation(id, turnId, speechId, number) {
    const session = await store.read(id);
    const turn = session.turns.find((t) => t.id === turnId && t.agentVersion === 1);
    const speech = turn?.speeches?.find((s) => s.id === speechId);
    if (!speech?.sourceNumbers?.includes(number) || !citationNumbers(speech.text).has(number)) return null;
    const source = turn.sources.find((s) => s.number === number);
    if (!source) return null;
    const access = readableSources();
    if (source.memory) {
      const snapshot = (await store.memory?.(id))?.[turnId];
      const original =
        Array.isArray(snapshot) &&
        snapshot.find((s) => s.number === number && s.memory && memoryKey(s) === memoryKey(source));
      return original && (await past?.valid(original, session.document, access)) ? original : null;
    }
    const allowed = canReadTurn(
      { sources: [source], reply: '' },
      access,
      session.document,
      session.anchor,
      (document) => portable?.allowsDocument?.(session.document, document) ?? true,
    );
    return allowed ? source : null;
  }

  const registry = companionSettings?.registry ?? bundledCompanions;
  const active = new Map();
  const removing = new Set();
  const offers = new Map();
  const declined = new Map();
  const researchOffers = new Map();
  const blobHash = (bytes) =>
    createHash('sha1')
      .update('blob ' + Buffer.byteLength(bytes) + '\0')
      .update(bytes)
      .digest('hex');
  const removed = async (id) =>
    removing.has(id) ||
    reflections?.isRemoved(id) ||
    sync?.isDiscussionDeleted?.(id) ||
    (await store.wasRemoved(id));
  function matchesArchive(session, round, path, oid) {
    // Use the same byte projection as the publisher. A local turn with a matching
    // index number alone cannot prove the author of an archived reply.
    const folder = path.split('/讨论/')[0];
    const index = round - 1;
    const [record] = discussionRecord(
      { ...session, sessionId: session.id, index, turn: session.turns[index] },
      { folder, text: folder + '/全文.txt' },
    );
    return record.path === path && blobHash(record.bytes) === oid;
  }
  const recall =
    projects?.recall &&
    createRecallGate({
      memory: async (id) => (await store.memory?.(id)) ?? {},
      nonce: randomUUID,
      hash: blobHash,
      find: (...args) => projects.recall(...args),
      removed,
      visible: (origin, document) => portable?.allowsDocument?.(origin, document) ?? true,
      versionVisible: (origin, version) =>
        portable?.allowsArchivedVersion?.(origin, version) ??
        portable?.allowsDocument?.(origin, version) ??
        true,
      async read(id) {
        try {
          return await store.read(id);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        }
      },
      matches: matchesArchive,
    });

  const access = recallAccess({ projects, preferencesForTurn, removed, portable, reflections });
  const past =
    usesReadingAgent && (store.all || projects?.recall)
      ? createReadingMemory({
          store,
          library,
          removed,
          visible: (origin, document) => portable?.allowsDocument?.(origin, document) ?? true,
          versionVisible: (origin, version) =>
            portable?.allowsArchivedVersion?.(origin, version) ??
            portable?.allowsDocument?.(origin, version) ??
            true,
          hash: blobHash,
          archive: projects,
          matches: matchesArchive,
          discovery: access.discovery,
        })
      : undefined;
  const reflection = bindReflection({
    registry,
    gate: recall,
    sync,
    blobHash,
    matchesArchive,
    access,
    reflections,
    preferencesForTurn,
    library,
    shelf,
    projects,
    portable,
    store,
    telemetry,
    authorizeModelInput,
    observeParagraph,
    removed,
    removing,
  });

  function dismiss(id, turnId) {
    if (typeof turnId !== 'string') return false;
    if (recall?.dismiss(id, turnId)) return true;
    const offer = offers.get(id);
    if (!offer || offer.turnId !== turnId) return false;
    offers.delete(id);
    declined.set(id, offer.suggestion);
    return true;
  }

  async function preferencesForTurn() {
    const preferences = await companionSettings.read();
    const sources = preferences.sources;
    if (sources.daily || sources.inbox) {
      const indexed = await projects?.readPreferences?.();
      sources.daily &&= indexed?.daily === true;
      sources.inbox &&= indexed?.inbox === true;
    }
    return preferences;
  }

  /** 只有存在的本机资料和真实选区才能发起讨论。 */
  async function create(document, selection) {
    const paired = selection?.pdfRanges !== undefined;
    if (paired && selection.scope === 'document') throw new Error('跨页划线需要有效的原文选区。');
    if (selection?.scope === 'document') {
      if (library.info) await library.info(document);
      else await library.text(document);
      if (document === selectionOnlyDocument) throw new Error('试点请从书中的选段或已有讨论开始提问。');
      const saved = (await store.list(document)).find((record) => record.anchor.scope === 'document');
      if (saved) return store.read(saved.id);
      return store.create(document, { scope: 'document', text: '', page: null, scroll: 0 });
    }
    const original = typeof selection?.text === 'string' ? selection.text : '';
    const text = paired ? original : original.trim().slice(0, 4000);
    if (!text) throw new Error('先选中一段原文。');
    const { item, body } = await library.text(document);
    if (paired && (item.kind !== 'pdf' || selection.start !== undefined || selection.end !== undefined))
      throw new Error('跨页划线仅适用于 PDF 的两段原文。');
    const pdfRanges = paired ? pdfSelection(selection.pdfRanges, selection.page, text, body) : undefined;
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
    if (highlighted && (pdfRanges || offsets.start !== undefined)) {
      const existing = (await store.list(document)).find(
        ({ anchor, turns }) =>
          (anchor.highlighted || turns) &&
          anchor.page === page &&
          anchor.start === start &&
          anchor.end === end &&
          samePdfRanges(anchor.pdfRanges, pdfRanges) &&
          anchor.text === text,
      );
      if (existing) return store.read(existing.id);
    }
    return store.create(document, {
      scope: 'selection',
      text,
      page,
      ...(pdfRanges && { pdfRanges }),
      ...(!paired &&
        typeof selection.sourcePrefix === 'string' && { sourcePrefix: selection.sourcePrefix.slice(-380) }),
      ...(!paired &&
        typeof selection.sourceSuffix === 'string' && {
          sourceSuffix: selection.sourceSuffix.slice(0, 380),
        }),
      scroll: Number.isFinite(scroll) ? Math.max(0, scroll) : 0,
      ...offsets,
      ...(highlighted && { highlighted }),
    });
  }

  /** 把上次进程未完成的回复标记为中断，保留已保存的回复片段。 */
  async function get(id, { preserveOffers = false } = {}) {
    // A read from another device must not dismiss the desktop's active offer.
    if (!preserveOffers) {
      recall?.dismiss(id);
      offers.delete(id);
    }
    const session = await store.read(id);
    if (active.has(id) || !session.turns.some((turn) => turn.state === 'streaming')) return session;
    return store.update(id, (current) => {
      if (!active.has(id)) markInterrupted(current);
    });
  }

  /** 恢复上次进程的待完成回复，保留所有已落盘内容。 */
  function markInterrupted(current) {
    for (const turn of current.turns) {
      if (turn.state === 'streaming') stopSpeech(turn, 'interrupted');
    }
  }

  /** 处理执行中的取消，回复进入可继续追问和重试的持久化状态。 */
  function cancel(id) {
    active.get(id)?.abort();
    return true;
  }

  async function remove(id, choice) {
    if (active.has(id)) throw new Error('请先停止生成，再删除这段讨论。');
    if (removing.has(id)) throw new Error('正在删除这段讨论。');
    removing.add(id);
    recall?.dismiss(id);
    offers.delete(id);
    declined.delete(id);
    try {
      // A repeated deletion can arrive after the local file was already removed.
      if (sync.isDiscussionDeleted?.(id)) return await sync.removeDiscussion(id);
      if (reflections) {
        if ((await store.read(id)).id !== id) throw new Error('找不到要删除的讨论。');
        if (!choice) {
          const affected = reflections.impact(id);
          if (affected.reviews.length || affected.questions.length || affected.marked)
            throw new Error('请先核对这场讨论关联的回顾和问题。');
          choice = { token: affected.token, questions: [], reviews: [] };
        }
        reflections.validateForget(id, choice);
      }
      try {
        if ((await store.read(id)).highlight) return await store.remove(id);
        return await sync.removeDiscussion(id);
      } finally {
        // A queued deletion can survive a failure unlinking the local file.
        // Leave the journal intact if we cannot establish which operation won.
        if (reflections) {
          if (sync.isDiscussionDeleted?.(id) || (await store.wasRemoved(id))) reflections.forget(id, choice);
          else reflections.cancelForget(id);
        }
      }
    } finally {
      removing.delete(id);
    }
  }

  /** 新建授权请求，明确归档结束于哪一轮讨论。 */
  async function propose(id, through) {
    return store.update(id, (current) => {
      if (current.proposal?.state === 'offered') return;
      const recent = through || current.turns.at(-1)?.id;
      const throughIndex = current.turns.findIndex((t) => t.id === recent);
      if (current.highlight || current.turns.slice(0, throughIndex + 1).some((t) => t.personalHighlights))
        throw Error('私人划线讨论仅保存在个人工作区。');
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
  async function ask(id, prompt, retryOf, send, windowSignal, options, personal) {
    if (active.has(id)) throw new Error('这段讨论正在生成回复。');
    if (removing.has(id)) throw new Error('正在删除这段讨论。');
    let text = typeof prompt === 'string' ? prompt.trim() : '';
    const request = options === undefined ? undefined : companionRequest.safeParse(options).data;
    if (
      options !== undefined &&
      (!request ||
        Boolean(retryOf) !== Boolean(request.retryWeb || request.retrySpeech) ||
        !companionSettings)
    )
      throw new Error('请检查阅读伙伴和讨论方式。只有两位伙伴能互相回应。');
    const accepting = request && 'accept' in request;
    if (accepting ? prompt !== '' : !text || text.length > 12_000)
      throw new Error('请输入 1 至 12000 个字符的提问。');
    const offer = offers.get(id);
    const roster = registry.snapshot();
    let companions;
    let retry;
    const controller = new AbortController();
    active.set(id, controller);
    const signal = AbortSignal.any([controller.signal, windowSignal]);
    const turn = {
      id: randomUUID(),
      question: text,
      reply: '',
      state: 'streaming',
      lookupVersion: 2,
      sources: [],
      createdAt: new Date().toISOString(),
    };
    let tracing = noDiscussionTrace;
    let memory = {};
    const dependencies = [];
    let approvedRecall;
    let recallVersion;
    let unavailable;

    function notify(update) {
      try {
        send(update);
      } catch {
        // The window may disappear between the IPC availability check and send.
        // Never demote a committed terminal turn on a delivery failure.
        controller.abort();
      }
    }

    // Public turns carry only a citation marker. The full text and its origin
    // stay in localHistory and are rechecked on each new request or citation.
    const verified = new Map();
    const approvedSnapshots = new WeakSet();
    const validMemory = (source) => approvedSnapshots.has(source);
    const validDependency = (key) => verified.has(key);
    const queried = [];

    /** 将最新一轮替换写入磁盘，再更新当前窗口。 */
    async function publish() {
      // A later lookup must never resolve an earlier speaker's invalid number.
      let visible = turn;
      if (turn.agentVersion) {
        const used = new Set();
        const speeches = turn.speeches.map((s) => {
          const markers = citationNumbers(s.text);
          const sourceNumbers = (s.sourceNumbers ?? []).filter((n) => markers.has(n));
          for (const n of sourceNumbers) used.add(n);
          return { ...s, sourceNumbers };
        });
        const sources = turn.sources
          .filter((source) => used.has(source.number))
          .map((source) =>
            source.memory
              ? {
                  kind: 'project',
                  memory: source.memory,
                  number: source.number,
                  contentHash: source.contentHash,
                  title: '过往讨论',
                  text: '查看当时的提问和回复',
                }
              : source.kind === 'project'
                ? { ...source, localOnly: true }
                : source,
          );
        visible = { ...turn, speeches, sources };
        delete visible.suggestion;
      }
      const session = await store.update(
        id,
        (current) => {
          // A reply may paraphrase private evidence without citing it. Another
          // device cannot verify those inputs from just the published Markdown.
          if (
            turn.agentVersion &&
            (dependencies.length ||
              turn.sources.some(
                (s) => s.kind === 'project' || (s.kind === 'library' && s.document !== current.document),
              ))
          )
            visible.requiresLocalReview = true;
          const index = current.turns.findIndex((item) => item.id === turn.id);
          if (index >= 0) current.turns[index] = visible;
          else {
            if (recallVersion && current.updatedAt !== recallVersion)
              throw new Error('讨论已更新，请重新提问。');
            if (accepting) {
              if (!offer || offer !== offers.get(id)) throw new Error('这项建议已失效。');
              checkOffer(offer, current.turns, request, roster);
            }
            if (
              retry?.speeches &&
              current.turns.some(
                (item) =>
                  item.retryOf === retry.id && (!item.retrySpeech || item.retrySpeech === turn.retrySpeech),
              )
            )
              throw new Error('该发言已经重试过了。');
            offers.delete(id);
            current.turns.push(visible);
          }
        },
        turn.agentVersion ? { turnId: turn.id, sources: turn.sources, dependencies } : undefined,
      );
      notify({ type: 'turn', turn: visible });
      if (turn.state !== 'streaming') {
        try {
          if (!visible.personalHighlights) sync?.enqueueDiscussion?.(session, visible);
        } catch {
          // 本地会话已经保存，启动时会重新补入同步队列。
        }
      }
      return session;
    }

    const delivery = [];
    async function finish(final, title) {
      if (!turn.reply.trim()) throw new Error('模型未返回可显示的回复。');
      turn.state = 'complete';
      if (final.stopReason === 'length') turn.truncated = true;
      const saved = await publish();
      if (
        turn.personalHighlights ||
        turn.action === 'recall' ||
        delivery.some((result) => result.status === 'gap') ||
        !suggestArchive ||
        saved.proposal?.state === 'offered' ||
        signal.aborted
      )
        return saved;
      if (turn.agentVersion) {
        if (!saved.proposal && saved.turns.filter((t) => t.state === 'complete').length === 3)
          return propose(id, turn.id).catch(() => saved);
        return saved;
      }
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
        retry = prior.turns.find(
          (item) => item.id === retryOf && ['failed', 'cancelled', 'interrupted'].includes(item.state),
        );
        if (!retry || retry.question !== text || (request?.retrySpeech && !retry.speeches))
          throw new Error('这条回复已经不能重试。');
        turn.retryOf = retry.id;
      }
      if (retry?.personalHighlights) personal = retry.personalHighlights;
      const handoff = personal || prior.highlight || prior.turns.some((t) => t.personalHighlights);
      if (handoff && !highlightAccess) throw Error('个人划线服务不可用。');
      if (handoff && !personal)
        personal = {
          refs: [],
          scope: prior.highlight?.isolated ? 'selection' : 'normal',
          draftId: randomUUID(),
        };
      if (personal) {
        turn.personalHighlights = personal;
        turn.requiresLocalReview = true;
        await highlightAccess.verify(personal.refs);
      }
      const strict = personal?.scope === 'only';
      let history = strict ? [] : prior.turns;
      if (personal && !strict) {
        history = await highlightAccess.allowedHistory(history);
      }
      if (personal)
        turn.personalHighlights = {
          ...personal,
          prior: history.filter((t) => t.personalHighlights).map((t) => t.id),
        };
      const relevant = history.flatMap((t) => t.personalHighlights?.refs ?? []);
      const selected = personal?.refs.map((r) => referenceText(r, strict));
      const selectionText = selected?.join('\n');
      const limited = personal && (personal.scope !== 'normal' || prior.highlight?.isolated);
      const noBook = Boolean(
        personal && (prior.highlight?.virtual || !(await highlightAccess.hasBook(prior.document))),
      );
      if (companionSettings) {
        const webRequested = webSearchPermission(text).requested;
        if (retry && webRequested !== Boolean(request?.retryWeb))
          throw new Error('重试联网问题需要重新同意联网。');
        if (webRequested) turn.webRequested = true;
        const preferences = usesReadingAgent
          ? { defaultId: (await companionSettings.read()).defaultId, sources: readableSources() }
          : await preferencesForTurn();
        if (usesReadingAgent) {
          memory = (await store.memory?.(id)) ?? {};
          if (past && !strict) {
            for (const previous of history) {
              const snapshot = memory[previous.id];
              if (!Array.isArray(snapshot)) continue;
              for (const source of snapshot) {
                if (
                  source.memory &&
                  (await past.valid(source, prior.document, preferences.sources, signal))
                ) {
                  verified.set(memoryKey(source), source);
                  approvedSnapshots.add(source);
                }
              }
            }
          }
        }
        companions = { preferences, roster: [], profiles: [], mode: 'independent', suggest: false };
        const visible = (document) => portable?.allowsDocument?.(prior.document, document) ?? true;
        const canRead = (item) =>
          usesReadingAgent
            ? canReadWithMemory(
                item,
                memory,
                preferences.sources,
                prior.document,
                prior.anchor,
                visible,
                validMemory,
                validDependency,
              )
            : canReadTurn(item, preferences.sources, prior.document, prior.anchor, visible);
        let ids = [preferences.defaultId];
        if (retry?.speeches) {
          const { root, speech, firstRound } = retryTarget(prior.turns, retry, roster, request?.retrySpeech);
          if (firstRound && !canRead(root)) throw new Error('首答使用的资料已不在授权范围。');
          history = prior.turns.slice(0, prior.turns.indexOf(root));
          ids = [speech.partnerId];
          turn.retrySpeech = speech.id;
          if (root.action) {
            turn.action = root.action;
            turn.acceptedFrom = root.acceptedFrom;
          }
          if (firstRound) {
            if (usesReadingAgent)
              dependencies.push(...turnDependencies(root, memory, prior.document, prior.anchor));
            companions.firstRound = firstRound;
            companions.mode = 'exchange';
          }
        } else if (accepting) {
          const { last, suggestion: proposal, speaker } = checkOffer(offer, prior.turns, request, roster);
          if (
            !canRead(last) ||
            prior.document === selectionOnlyDocument ||
            (!usesReadingAgent && limitsHistory(last.question))
          )
            throw new Error('原讨论的资料授权已变化，请重新提问。');
          text = turn.question = last.question;
          turn.action = proposal.kind;
          turn.acceptedFrom = last.id;
          companions.originalQuestion = text;
          if (proposal.kind === 'invite') {
            ids = [proposal.partnerId];
            companions.invitationReason = proposal.reason;
          } else {
            if (!maySuggestWeb(text) || !(await publicWeb?.enabled()))
              throw new Error('本轮不能联网，请检查资料范围和设备设置。');
            const title = (await library.info(prior.document)).title;
            const context = publicQueryGuards(title, prior.anchor.text, history, undefined, {
              profiles: roster.filter((p) => p.id === speaker),
              roster,
            });
            if (!isSafePublicQuery(request.query, context, text))
              throw new Error('请使用可公开的关键词，勿包含个人信息、原文或位置。');
            ids = [speaker];
            companions.approvedQuery = request.query;
            companions.previousAnswer = last.reply;
          }
        } else {
          if (request && 'ids' in request) {
            ids = request.ids;
            companions.mode = request.mode;
          }
          companions.suggest =
            !personal &&
            !retry &&
            ids.length === 1 &&
            prior.document !== selectionOnlyDocument &&
            (usesReadingAgent || !limitsHistory(text)) &&
            !webRequested;
        }
        companions.roster = rosterForTurn(roster, ids, companions.suggest);
        turn.speeches = allocateSpeeches(companions, ids, randomUUID);
        if (accepting) turn.speeches[0].replyTo = prior.turns.at(-1).speeches[0].id;
      }
      const eligible =
        !usesReadingAgent &&
        companions &&
        recall &&
        request &&
        'ids' in request &&
        !retry &&
        prior.document !== selectionOnlyDocument &&
        !turn.webRequested;
      if (eligible) {
        const scope = explicitLocalScope(text);
        const intent = recallIntent(text, scope);
        const discovery = intent
          ? access.discovery(prior.document, companions.preferences.sources)
          : undefined;
        let contextKey;
        if (intent === 'related' && discovery && companions.preferences.sources.shelf && reflection) {
          const suggestion = await reflection.daily(id, text);
          if (suggestion && (request.recall || !researchOffers.has(id))) {
            discovery.preferred = suggestion.ids;
            contextKey = suggestion.key;
          }
        }
        const decision = await recall.prepare({
          current: prior,
          question: text,
          scope,
          companions,
          choice: request.recall,
          discovery,
          contextKey,
          signal,
        });
        signal.throwIfAborted();
        if (decision.recallOffer) {
          if (contextKey) researchOffers.set(id, decision.recallOffer.token);
          offers.delete(id);
          return { ...prior, recallOffer: decision.recallOffer };
        }
        if (decision.note) turn.searchNote = decision.note;
        unavailable = decision.unavailable;
        if (decision.approved) {
          approvedRecall = decision.approved;
          recallVersion = prior.updatedAt;
          turn.action = 'recall';
          companions.suggest = false;
        }
      } else {
        recall?.dismiss(id);
        if (request?.recall) throw new Error('这次回看已失效，请重新提问。');
      }
      if (usesReadingAgent && !approvedRecall && !unavailable) turn.agentVersion = 1;
      tracing = personal ? noDiscussionTrace : (telemetry?.start(Boolean(retryOf)) ?? noDiscussionTrace);
      const session = await publish();
      signal.throwIfAborted();
      if (unavailable) {
        fixedReply({ turn }, unavailable);
        turn.state = 'complete';
        return await publish();
      }
      // Scope-only requests need the origin's identity, never an eager OCR or full-body read.
      const scope =
        session.document === selectionOnlyDocument
          ? 'selection'
          : turn.agentVersion
            ? undefined
            : desktopScope(text);
      const webIntent =
        publicWeb && !companions && !planIntent && session.document !== selectionOnlyDocument
          ? webSearchIntent(text)
          : undefined;
      const metadataOnly =
        companions ||
        planIntent ||
        scope !== 'current' ||
        (webIntent?.kind === 'search' && webIntent.onlyWeb);
      const { item, body } = noBook
        ? { item: { id: session.document, title: '个人划线', kind: 'txt' }, body: {} }
        : library.info && metadataOnly
          ? { item: await library.info(session.document), body: {} }
          : await library.text(session.document);
      const run = {
        item,
        body,
        anchor:
          personal && (strict || selected.length || prior.highlight)
            ? { scope: 'selection', page: null, text: selectionText ?? '' }
            : session.anchor,
        personalSelection: selected,
        noCurrentDocument: noBook,
        history,
        companions,
        selectionOnlyDocument: limited ? session.document : selectionOnlyDocument,
        ...(approvedRecall && {
          recall: {
            explicit: approvedRecall.explicit,
            material: approvedRecall.material,
            validate: () => access.validate(session.document, approvedRecall, companions.preferences),
          },
        }),
        planIntent: approvedRecall ? (planIntent ?? planRetrievalIntent) : planIntent,
        observeParagraph,
        delivery,
        authorizeModelInput,
        loadBody:
          (planIntent || companions) && library.info
            ? async () => (await library.text(session.document)).body
            : undefined,
        webIntent,
        publicWeb,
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
      };
      const initial = companions?.preferences.sources;
      const final = turn.agentVersion
        ? await runReadingAgent({
            ...run,
            memory,
            dependencies,
            permissions: initial,
            validMemory,
            validDependency,
            pastDiscussions:
              !limited && past
                ? async (query, permissions) => {
                    const found = await past.search({ session: prior, permissions, query, signal }, queried);
                    queried.push(...found);
                    return found;
                  }
                : undefined,
            async validate() {
              signal.throwIfAborted();
              if (personal) await highlightAccess.verify([...relevant, ...personal.refs]);
              const current = readableSources();
              const changed = '资料权限已变化，请重新提问。';
              if (past) {
                const check = new Map(verified);
                for (const source of queried) check.set(memoryKey(source), source);
                for (const source of check.values()) {
                  if (!(await past.valid(source, item.id, current, signal))) throw new Error(changed);
                }
              }
              if (
                dependencies.some(
                  (d) =>
                    typeof d !== 'string' &&
                    'document' in d &&
                    d.document !== item.id &&
                    portable?.allowsDocument?.(item.id, d.document) === false,
                ) ||
                turn.sources.some(
                  (s) =>
                    s.kind === 'library' &&
                    s.document !== item.id &&
                    portable?.allowsDocument?.(item.id, s.document) === false,
                ) ||
                JSON.stringify(current) !== JSON.stringify(initial)
              )
                throw new Error(changed);
              signal.throwIfAborted();
            },
          })
        : await runDiscussion(run);
      const suggestion = turn.suggestion;
      delete turn.suggestion;
      // A completed model stream may contain no usable answer. The graph has
      // already finished independent speakers, so never stop a pending peer here.
      if (turn.speeches?.some((s) => s.state === 'failed')) {
        turn.state = 'failed';
        if (turn.agentVersion) return await publish();
        const missing = [];
        if (delivery.some((result) => result.status === 'missing_verification')) missing.push('事实核对');
        if (delivery.some((result) => result.status === 'missing_judgment')) missing.push('判断');
        turn.error ??= missing.length
          ? '伙伴没有完整给出你要求的' +
            missing.join('或') +
            '。' +
            (turn.reply.trim() ? '已保留通过校验的部分。' : '')
          : '发言未通过校验，未展示无法核实的内容。';
        if (final?.stopReason === 'length') turn.truncated = true;
        return await publish();
      }
      if (!final) {
        turn.state = 'complete';
        return await publish();
      }
      const originInEvidence = turn.sources.some(
        (source) => source.kind === 'library' && source.document === item.id,
      );
      const saved = await finish(final, !planIntent || originInEvidence ? item.title : '');
      const last = saved.turns.at(-1);
      if (!companions?.suggest || !suggestion || last.id !== turn.id || signal.aborted) return saved;
      if (
        suggestion.kind === 'web' &&
        (!maySuggestWeb(text) ||
          !isSafePublicQuery(
            suggestion.query,
            publicQueryGuards(item.title, prior.anchor.text, history, turn, companions),
            text,
          ))
      )
        return saved;
      const rejected = declined.get(id);
      if (
        rejected?.kind === suggestion.kind &&
        (rejected.reason === suggestion.reason ||
          (suggestion.kind === 'web' && rejected.query === suggestion.query))
      )
        return saved;
      offers.set(id, {
        turnId: turn.id,
        count: saved.turns.length,
        speaker: turn.speeches[0].partnerId,
        targetVersion:
          suggestion.kind === 'invite'
            ? roster.find((p) => p.id === suggestion.partnerId)?.version
            : undefined,
        suggestion,
      });
      // Offer metadata lives only in this window's response, never a snapshot or sync job.
      return { ...saved, turns: [...saved.turns.slice(0, -1), { ...last, suggestion }] };
    } catch (error) {
      // 参数错误发生在创建消息之前，避免将无效重试写入讨论。
      const stored = await store.read(id);
      const persisted = stored.turns.find((item) => item.id === turn.id);
      if (!persisted) throw error;
      if (persisted.state !== 'streaming') return stored;
      delete turn.suggestion;
      stopSpeech(turn, signal.aborted ? 'cancelled' : 'failed');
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

  return {
    reflection,
    resolveCitation,
    create,
    get,
    list: store.list,
    cancel,
    ask,
    dismiss,
    propose,
    respondToProposal,
    remove,
  };
}
