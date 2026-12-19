import { citationNumbers } from '../shared/citations.js';
import { lookupLabels } from './lookup-status.js';
import { createCompanionPicker } from './companion-picker.js';
import { appendDiscussionMessages, appendSuggestion, recallCard, workPermissionCard } from './companion-messages.js';
import { createReflectionPanel } from './reflection-panel.js';
import { deletionChoices } from './reflection-fields.js';
import { createDiscussionExcerpt, pageLabel } from './discussion-excerpt.js';
import { createDiscussionLayout } from './discussion-layout.js';
import { createDiscussionQualityPanel } from './discussion-quality.js';

const discussion = window.readingAssistant.discussion;
const openButton = document.querySelector('#open-discussion');
const fullDocument = document.querySelector('#discuss-document');
const closeButton = document.querySelector('#close-discussion');
const panel = document.querySelector('#discussion-panel');
const history = document.querySelector('#discussion-history');
const historyControl = document.querySelector('#discussion-history-control');
const origin = document.querySelector('#discussion-origin');
const messages = document.querySelector('#discussion-messages');
const status = document.querySelector('#discussion-status');
const form = document.querySelector('#discussion-form');
const prompt = document.querySelector('#discussion-question');
const ask = document.querySelector('#ask-discussion');
const cancel = document.querySelector('#stop-discussion');
const archive = document.querySelector('#archive-proposal');
const archiveCaption = document.querySelector('#archive-caption');
const archiveApprove = document.querySelector('#archive-approve');
const archiveDecline = document.querySelector('#archive-decline');
const archiveLink = document.querySelector('#archive-link');
const offerArchive = document.querySelector('#offer-archive');
const deleteButton = document.querySelector('#delete-discussion');
const deleteDialog = document.querySelector('#delete-discussion-dialog');
const deleteCancel = document.querySelector('#cancel-delete-discussion');
const deleteConfirm = document.querySelector('#confirm-delete-discussion');
const deleteError = document.querySelector('#delete-discussion-error');
const deletionStatus = document.querySelector('#discussion-deletion-status');
const deletionMessage = document.querySelector('#discussion-deletion-message');
const deletionRetry = document.querySelector('#discussion-deletion-retry');
const deletionLink = document.querySelector('#discussion-deletion-link');
const sync = window.readingAssistant.sync;
const states = { failed: '生成失败', cancelled: '已停止', interrupted: '上次生成中断', streaming: '正在回复' };
const missingCitation = '未找到对应的引用来源';

function webCard(source, openSource) {
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.className = 'discussion-source';
  summary.textContent = `[${source.number}] 公开网页 · ${source.title}`;
  const info = document.createElement('p');
  info.textContent = [source.url, source.publishedAt && '发布于 ' + source.publishedAt.slice(0, 10),
    source.retrievedAt && '查阅于 ' + source.retrievedAt.slice(0, 10)].filter(Boolean).join(' · ');
  const excerpt = document.createElement('blockquote');
  excerpt.textContent = source.text;
  const open = document.createElement('button');
  open.type = 'button';
  open.textContent = '打开原网页';
  open.addEventListener('click', openSource);
  details.append(summary, info, excerpt, open);
  return details;
}

/** 让历史讨论和当前选区共用同一对话面板。 */
export function createDiscussionPanel({ openSource, onVisibility, onPreview, onChanged, sameAnchor, getBooks, writing }) {
  let documentId;
  let localOnly = false;
  let trigger;
  let creating = false;
  let session;
  let generation = 0;
  const running = new Map();
  let syncState;
  let focusedArchive;
  let changingArchive = false;
  let deleting = false;
  let deleteTarget;
  let deletionSelection;
  let deleted;
  const companions = createCompanionPicker(prompt);
  const quality = createDiscussionQualityPanel(panel, messages);
  const layout = createDiscussionLayout(panel, messages);
  const showExcerpt = createDiscussionExcerpt(id => getBooks?.()?.find(item => item.id === id), origin);
  closeButton.before(layout.toggle);
  const reflection = createReflectionPanel(window.readingAssistant, { getBooks, openSource, writing });
  const expandViewpoint = document.querySelector('#archive-write');
  const reflectionTools = document.querySelector('#discussion-reflection-tools');
  const reflectionButton = document.querySelector('#discussion-reflection');
  const markButton = document.querySelector('#discussion-mark-later');
  const impact = document.querySelector('#reflection-impact');
  let markedSession;
  let marking = false;
  let companionSettings;
  let settingsError = '';
  let settingsRevision = 0;
  let suggestionId;
  let pendingRecall;
  let permission;
  let preview;

  const settings = window.readingAssistant.settings;
  settings?.onCompanionsChanged?.(async () => {
    if (panel.hidden) return;
    const revision = ++settingsRevision;
    try {
      const state = await settings.companions();
      if (panel.hidden || revision !== settingsRevision) return;
      companionSettings = state;
      const priorError = settingsError;
      settingsError = state.error ? '无法载入阅读伙伴，请检查设置。' + state.error : '';
      if (session) companions.refresh(state, session.turns);
      if (priorError || settingsError) {
        status.textContent = settingsError;
        render();
      }
    } catch (error) {
      if (!panel.hidden && revision === settingsRevision) status.textContent = error.message;
    }
  });

  function releaseRecall(id, token) {
    void discussion.dismiss(id, token).catch(() => {
      if (session?.id === id && !panel.hidden) status.textContent = '回看建议未能撤销，请重新打开讨论。';
    });
  }

  function discardRecall() {
    if (!pendingRecall) return;
    const { card, id, token } = pendingRecall;
    pendingRecall = undefined;
    card.remove();
    releaseRecall(id, token);
  }

  // 授权只属于正在等待的提问。切走时拒绝，停止或收到终态时直接撤掉按钮。
  function clearPermission(id) {
    if (!permission || permission.id !== id) return;
    permission.card.remove();
    permission = undefined;
  }

  function confirmWork(id, update, visible) {
    const { token, turnId } = update;
    const version = generation;
    const answer = allowed => {
      void discussion.respondPermission(id, token, allowed).catch(error => {
        if (generation === version && session?.id === id && !panel.hidden) status.textContent = error.message;
      });
    };
    const turn = session?.turns.at(-1);
    if (!visible || update.kind !== 'work' || turn?.id !== turnId || turn.state !== 'streaming') {
      answer(false);
      return;
    }
    const decide = allowed => {
      if (permission?.card !== card) return;
      clearPermission(id);
      answer(allowed);
    };
    const card = workPermissionCard(decide);
    permission = { id, card, decide };
    status.textContent = '';
    messages.append(card);
    messages.scrollTop = messages.scrollHeight;
    card.querySelector('p').focus();
  }

  // 点击之前保留发送时的收件人与交叉讨论模式。编辑、切换或关闭均作废旧卡片。
  function offerRecall(text, options, offer) {
    const card = recallCard(text, offer, (approved, selected) => {
      if (pendingRecall?.card !== card) return;
      if (approved === undefined) {
        discardRecall();
        prompt.value = text;
        render();
        prompt.focus();
        return;
      }
      pendingRecall = undefined;
      const recall = { token: offer.token, approved, ...(selected && { selected }) };
      void send(text, undefined, { ...options, recall });
      prompt.focus();
    });
    pendingRecall = { card, id: session.id, token: offer.token };
    status.textContent = '';
  }

  function showMark(id, marked) {
    if (session?.id !== id || markedSession !== id) return;
    markButton.textContent = marked ? '已标记 · 取消' : '以后再想';
    markButton.setAttribute('aria-pressed', String(marked));
    markButton.disabled = false;
  }

  function renderReflection(active) {
    reflectionTools.hidden = !reflection || Boolean(pendingRecall);
    if (!reflection) return;
    reflectionButton.disabled = Boolean(active || creating || marking);
    const id = session?.turns.some(turn => turn.state === 'complete') && session.id;
    markButton.hidden = !id;
    if (markedSession === id) return;
    markedSession = id;
    if (!id) return;
    markButton.disabled = true;
    markButton.textContent = '读取标记…';
    void window.readingAssistant.reflection.snapshot().then(state => showMark(id, state.marks.includes(id)))
      .catch(() => {
        if (session?.id === id) markButton.textContent = '标记暂不可用';
      });
  }

  reflectionButton.addEventListener('click', () => {
    if (!reflection || pendingRecall) return;
    const ids = companions.request()?.ids;
    void reflection.open({ session: markedSession || undefined, ids });
  });
  markButton.title = '只标记这场讨论以便日后查找，不授权伙伴回看原话。';
  markButton.addEventListener('click', async () => {
    if (!markedSession || marking || pendingRecall) return;
    const id = markedSession;
    const marked = markButton.getAttribute('aria-pressed') !== 'true';
    marking = markButton.disabled = reflectionButton.disabled = deleteButton.disabled = true;
    try {
      const state = await window.readingAssistant.reflection.change({ type: 'mark', session: id, marked });
      showMark(id, state.marks.includes(id));
      if (session?.id === id) status.textContent = marked ? '已留待以后再想。标记不会授权回看。' : '已取消标记。';
    } catch (error) {
      if (session?.id === id) status.textContent = error.message;
    } finally {
      marking = false;
      if (session?.id === id) markButton.disabled = false;
      render();
    }
  });

  function validSuggestion(turn) {
    return turn?.id === suggestionId && turn === session?.turns.at(-1) &&
      turn?.state === 'complete' && !running.has(session.id);
  }

  async function dismissSuggestion(turn) {
    if (!validSuggestion(turn)) return;
    const id = session.id;
    suggestionId = undefined;
    render();
    prompt.focus();
    try {
      const dismissed = await discussion.dismiss(id, turn.id);
      if (!dismissed && session?.id === id) status.textContent = '这条建议已失效。';
    } catch (error) {
      if (session?.id === id) status.textContent = error.message;
    }
  }

  /** 新讨论只在点击时按发言查找来源，主进程对照本轮记录及当前权限。 */
  async function openCitation(turn, speech, number, openPage = false) {
    const version = generation;
    const id = session.id;
    try {
      const source = Number.isSafeInteger(number) && number > 0 && speech.sourceNumbers?.includes(number)
        ? await discussion.resolveCitation(id, turn.id, speech.id, number) : null;
      if (generation !== version || session?.id !== id || panel.hidden) return;
      if (!source || source.number !== number) {
        status.textContent = missingCitation;
        return;
      }
      if (status.textContent === missingCitation) status.textContent = '';
      if (source.kind === 'web' && !openPage) {
        const details = webCard(source, () => void openCitation(turn, speech, number, true));
        details.open = true;
        const card = document.createElement('div');
        card.className = 'discussion-sources';
        card.append(details);
        preview = { turn: turn.id, speech: speech.id, card };
        render();
        details.querySelector('summary').focus();
      } else await goToSource(source);
    } catch (error) {
      if (generation === version && session?.id === id) status.textContent = error.message;
    }
  }

  /** 旧讨论沿用历史卡片，新讨论只在正文显示引用编号。 */
  function renderTurn(turn, index, replies) {
    const node = document.createElement('section');
    node.className = 'discussion-turn';
    node.setAttribute('aria-label', `第 ${index + 1} 轮`);
    const agent = turn.agentVersion === 1;
    appendDiscussionMessages(node, turn, session.turns, {
      onReply: reply => replies.push({ ...reply, turn, round: index + 1 }),
      openCitation,
      preview,
    });

    if (!agent && turn.sources.length && turn.reply) {
      const cited = citationNumbers(turn.reply);
      const references = document.createElement('div');
      references.className = 'discussion-sources';
      for (const source of turn.sources) {
        if (!cited.has(source.number) && !(turn.state === 'complete' && !cited.size)) continue;
        if (source.kind === 'web') {
          if (!cited.has(source.number)) continue;
          references.append(webCard(source, () => void goToSource(source)));
          continue;
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'discussion-source';
        const location = source.page ? ' · ' + pageLabel(source) : source.locator ? ` · ${source.locator}` : '';
        button.textContent = `${cited.has(source.number) ? '[' + source.number + ']' : '查阅'} ${source.title}${location}`;
        button.title = source.text;
        button.addEventListener('click', () => void goToSource(source));
        references.append(button);
      }
      node.append(references);
    }
    const lookups = agent ? [] : lookupLabels(turn);
    const coverage = !agent && turn.chapterCoverage;
    const chapterDetail = coverage && [
      `章节摘要覆盖 ${coverage.summarized.length} / ${coverage.total}`,
      coverage.missing.length ? `待提炼 ${coverage.missing.join('、')}` : '',
    ].filter(Boolean).join(' · ');
    const state = agent && turn.state === 'streaming' ? '' : states[turn.state];
    const note = !agent && turn.searchNote;
    if (note || state || turn.truncated || lookups.length || chapterDetail) {
      const detail = document.createElement('p');
      detail.className = 'discussion-detail';
      detail.textContent = [state, turn.error, ...new Set(lookups), note, chapterDetail,
        turn.truncated ? '回复达到长度上限' : ''].filter(Boolean).join(' · ');
      node.append(detail);
    }
    const stopped = ['failed','cancelled','interrupted'].includes(turn.state);
    if (stopped && (turn.action === 'web' || turn.action === 'recall')) {
      const note = document.createElement('p');
      note.className = 'discussion-detail';
      note.textContent = turn.action === 'recall' ? '本次回看许可已使用。如需再看，请重新提问并确认。' :
        '本次联网许可已使用。如需再查，请重新提出联网要求。';
      node.append(note);
    } else if (stopped) {
      const targets = turn.speeches?.length
        ? turn.speeches.filter(item => ['failed','cancelled','interrupted'].includes(item.state))
        : [undefined];
      const retries = session.turns.filter(item => item.retryOf === turn.id);
      for (const target of targets) {
        if (retries.some(item => !target || !item.retrySpeech || item.retrySpeech === target.id)) continue;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'ui-icon-retry';
        retry.textContent = target ? `重试${target.name}的发言` : '重试';
        if (turn.webRequested) retry.textContent = '同意重新联网并' + retry.textContent;
        retry.disabled = running.has(session.id) || Boolean(pendingRecall) || Boolean(settingsError);
        const options = targets.length > 1 || turn.webRequested ? {
          ...(targets.length > 1 && { retrySpeech: target.id }),
          ...(turn.webRequested && { retryWeb: true }),
        } : undefined;
        retry.addEventListener('click', () => {
          if (retry.isConnected) void send(turn.question, turn.id, options);
        });
        node.append(retry);
      }
    }
    if (validSuggestion(turn)) {
      appendSuggestion(node, turn, companions, options => {
        if (validSuggestion(turn)) void send('', undefined, options);
      }, () => dismissSuggestion(turn));
    }
    return node;
  }

  /** 同步显示当前会话，并在本来位于末尾时随流式内容更新。 */
  function render() {
    const follow = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 120;
    const previousScroll = messages.scrollTop;
    const hasQuote = Boolean(session?.anchor.text);
    showExcerpt(session);
    origin.hidden = !hasQuote;
    fullDocument.hidden = Boolean(session);
    form.hidden = !session || Boolean(pendingRecall);
    panel.querySelector('h2').textContent = hasQuote ? '选区讨论' : session ? '全文讨论' : '讨论历史';
    prompt.placeholder = (hasQuote ? '围绕这段原文提问' : '围绕整份资料提问') + '，输入 @ 选择伙伴';
    const active = session && running.has(session.id);
    ask.disabled = creating || Boolean(active) || Boolean(pendingRecall) || Boolean(settingsError);
    prompt.readOnly = creating || Boolean(active && session.turns.at(-1)?.state !== 'streaming');
    companions.setBusy(ask.disabled);
    renderReflection(active);
    cancel.hidden = !active;
    const markOnly = session?.anchor.highlighted && !session.turns.length;
    deleteButton.hidden = Boolean(pendingRecall) || !session?.id || (!session.turns.length && !markOnly);
    deleteButton.textContent = markOnly ? '删除标记…' : '删除讨论…';
    deleteButton.disabled = deleting || creating || marking || Boolean(active);
    const replies = [];
    messages.replaceChildren(...(session?.turns || []).map((turn, index) => renderTurn(turn, index, replies)));
    quality.update(session, replies, panel.hidden);
    if (pendingRecall) messages.append(pendingRecall.card);
    if (permission) messages.append(permission.card);
    messages.scrollTop = follow ? messages.scrollHeight : previousScroll;
    renderArchive();
    renderDeletion();
  }

  function renderDeletion() {
    deletionStatus.hidden = !deleted;
    if (!deleted) return;
    const job = syncState?.jobs.find(item => item.id === deleted.jobId);
    const labels = {
      queued: '等待同步删除知识库副本。', working: '正在从知识库删除。',
      failed: job?.error || '知识库删除失败，可以重试。', review: '知识库删除等待 GitHub 合入。',
      published: '知识库副本已删除。',
    };
    deletionMessage.textContent = '本机讨论已删除。' + (deleted.remote ? labels[job?.status || 'queued'] : '');
    deletionRetry.hidden = !job || !['failed', 'review'].includes(job.status);
    deletionRetry.textContent = job?.status === 'review' ? '检查合入状态' : '重试删除同步';
    deletionLink.hidden = !job?.receipt?.url;
  }

  async function removeDiscussion() {
    if (deleting || !deleteTarget || (reflection && !deletionSelection)) return;
    const { id, document: owner } = deleteTarget;
    deleting = deleteCancel.disabled = deleteConfirm.disabled = true;
    deleteError.hidden = true;
    try {
      deleted = deletionSelection ? await discussion.remove(id, deletionSelection()) : await discussion.remove(id);
    } catch (error) {
      deleteError.textContent = error.message;
      deleteError.hidden = false;
      return;
    } finally {
      deleting = deleteCancel.disabled = deleteConfirm.disabled = false;
    }
    deleteDialog.close();
    onChanged(owner);
    if (session?.id === id) {
      session = undefined;
      onPreview?.();
    }
    status.textContent = '';
    render();
    closeButton.focus();
    const version = ++generation;
    try {
      const records = await discussion.list(owner);
      if (version === generation) renderHistory(records);
    } catch (error) {
      if (version === generation) status.textContent = error.message;
    }
    window.dispatchEvent(new Event('reading-sync-refresh'));
  }

  /** 显示授权范围和归档位置，已授权任务随后显示回读状态。 */
  function renderArchive() {
    const proposal = session?.proposal;
    const offered = proposal?.state === 'offered';
    const approved = proposal?.state === 'approved';
    const jobId = approved ? proposal.jobId : undefined;
    if (jobId !== focusedArchive) {
      focusedArchive = jobId;
      window.dispatchEvent(new CustomEvent('reading-archive-focus', { detail: jobId }));
    }
    archive.hidden = Boolean(pendingRecall) || (!offered && !approved);
    offerArchive.hidden = localOnly || Boolean(pendingRecall) || !session?.turns.length || Boolean(offered) || running.has(session?.id);
    archiveApprove.hidden = archiveDecline.hidden = !offered;
    archiveLink.hidden = true;
    if (expandViewpoint) expandViewpoint.hidden = true;
    if (offered) {
      const through = session.turns.findIndex(turn => turn.id === proposal.through) + 1;
      const range = through === 1 ? '第 1 轮' : `第 1 至第 ${through} 轮`;
      const destination = syncState?.viewpointsFolder;
      archiveCaption.textContent = `将${range}讨论提炼为观点${destination ? '，保存到 ' + destination : ''}。完整讨论归入当前资料的目录。` +
        (syncState?.enabled ? '' : '请先启用知识库同步。');
      archiveApprove.disabled = changingArchive || !syncState?.enabled;
      archiveDecline.disabled = changingArchive;
    } else if (approved) {
      const job = syncState?.jobs.find(item => item.id === proposal.jobId);
      const labels = { queued: '待处理', working: '正在处理', failed: '失败，可在知识库同步中重试', review: '待 GitHub 合入', published: '已归档' };
      archiveCaption.textContent = [proposal.project || syncState?.viewpointsFolder, labels[job?.status] || '待同步']
        .filter(Boolean).join(' · ');
      archiveLink.hidden = !job?.receipt?.url;
      if (expandViewpoint && writing?.fromViewpoint && ['published', 'review'].includes(job?.status)) {
        expandViewpoint.hidden = false;
      }
    }
  }

  /** 确认或拒绝当前授权请求，防止重复点击和跨讨论更新。 */
  async function respondArchive(approved) {
    if (!session?.proposal || changingArchive) return;
    const id = session.id;
    changingArchive = true;
    renderArchive();
    try {
      const next = await discussion.respond(id, session.proposal.id, approved);
      if (session?.id === id) {
        session = next;
        syncState = await window.readingAssistant.sync.status(next.proposal?.jobId);
        render();
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      changingArchive = false;
      renderArchive();
    }
  }

  /** 更新历史菜单并保留当前线程。 */
  function renderHistory(records, ids) {
    const saved = records.filter(record => (record.turns || record.anchor.highlighted) && (!ids || ids.includes(record.id)));
    history.replaceChildren(new Option('选择历史讨论…', ''), ...saved.map(record =>
      new Option(record.anchor.text.slice(0, 56) || '全文讨论', record.id)));
    historyControl.hidden = saved.length === 0;
    history.value = session?.id || '';
  }

  /** 载入已保存的消息并恢复原始选区。 */
  async function showSession(id, version) {
    permission?.decide(false);
    preview = undefined;
    quality.reset();
    if (pendingRecall) {
      discardRecall();
      render();
    }
    const saved = await discussion.get(id);
    if (generation !== version) return;
    session = saved;
    onPreview?.(saved);
    suggestionId = undefined;
    companions.restore(companionSettings, saved.turns);
    prompt.value = '';
    history.value = session.id;
    status.textContent = settingsError;
    render();
    messages.scrollTop = messages.scrollHeight;
  }

  function close(restoreFocus = true) {
    if (panel.hidden) return;
    generation += 1;
    permission?.decide(false);
    preview = undefined;
    quality.reset();
    companions.closeMenu();
    suggestionId = undefined;
    discardRecall();
    panel.hidden = true;
    showExcerpt(null);
    layout.reset();
    openButton.setAttribute('aria-expanded', 'false');
    onVisibility(false);
    if (restoreFocus) {
      const target = trigger?.isConnected && !trigger.hidden ? trigger : openButton;
      target.focus({ preventScroll: true });
    }
  }

  /** 首次提问前只预览选区。只有真实消息才形成书架标记。 */
  async function open({ anchor, ids, from = openButton } = {}) {
    if (!documentId) return;
    permission?.decide(false);
    preview = undefined;
    const owner = documentId;
    const version = ++generation;
    deleted = undefined;
    trigger = from;
    panel.hidden = false;
    openButton.setAttribute('aria-expanded', 'true');
    onVisibility(true);
    session = undefined;
    suggestionId = undefined;
    discardRecall();
    prompt.value = '';
    historyControl.hidden = true;
    status.textContent = '正在读取讨论…';
    render();
    fullDocument.hidden = true;
    closeButton.focus();
    try {
      const revision = ++settingsRevision;
      const [records, state] = await Promise.all([
        discussion.list(owner),
        window.readingAssistant.settings?.companions?.().catch(error => ({ error: error.message })),
      ]);
      if (generation !== version) return;
      if (revision === settingsRevision) {
        companionSettings = state?.profiles ? state : undefined;
        settingsError = state?.error ? '无法载入阅读伙伴，请检查设置。' + state.error : '';
      }
      renderHistory(records, ids?.length > 1 ? ids : undefined);
      const matching = anchor ? records.find(record => sameAnchor(record.anchor, anchor)) :
        ids?.length === 1 ? records.find(record => record.id === ids[0]) : undefined;
      if (matching) {
        await showSession(matching.id, version);
        if (generation !== version) return;
        if (anchor) prompt.focus();
        else origin.focus();
      } else if (anchor) {
        session = { document: owner, anchor, turns: [] };
        onPreview?.(session);
        companions.restore(companionSettings, []);
        status.textContent = settingsError || '发出第一条问题后，原文会留下讨论标记。';
        render();
        prompt.focus();
      } else {
        status.textContent = ids?.length > 1 ? '这段原文关联多条讨论，请选择要查看的一条。'
          : '从历史中选择讨论，或圈选正文开始新讨论。';
        render();
        fullDocument.hidden = Boolean(ids);
        if (ids?.length > 1) history.focus();
      }
    } catch (error) {
      if (generation === version) status.textContent = error.message;
    }
  }

  /** 把查阅的来源交还给阅读器，保留当前讨论。 */
  async function goToSource(source) {
    try {
      await openSource(source);
    } catch (error) {
      status.textContent = error.message;
    }
  }

  /** 提交后用持久化的更新替换该轮，切换会话时旧请求继续独立进行。 */
  async function send(text, retryOf, options) {
    if (!session || (!text.trim() && !options?.accept) || creating || pendingRecall || running.has(session.id)) return;
    suggestionId = undefined;
    const draft = session;
    const owner = session.document;
    const version = generation;
    let sentSession = session;
    if (!draft.id) {
      creating = true;
      render();
      try {
        sentSession = await discussion.create(owner, draft.anchor);
        if (session === draft) session = sentSession;
      } catch (error) {
        if (generation === version) {
          status.textContent = error.message;
          prompt.value = text;
        }
        return;
      } finally {
        creating = false;
        render();
      }
    }
    const id = sentSession.id;
    const previousCount = sentSession.turns.length;
    let recorded = previousCount > 0;
    const run = { waiting: true, stopped: false };
    running.set(id, run);
    if (session?.id === id) {
      status.textContent = '';
      render();
    }
    try {
      const onUpdate = update => {
        if (running.get(id) !== run) return;
        if (update.type === 'permission') {
          if (!run.stopped) confirmWork(id, update, generation === version && session?.id === id && !panel.hidden);
          return;
        }
        if (update.type === 'turn' && !recorded) {
          recorded = true;
          onChanged(owner);
        }
        if (session?.id !== id) return;
        if (update.type === 'progress') {
          if (run.waiting && !run.stopped && !permission) status.textContent = update.message;
          return;
        }
        if (update.type !== 'turn') return;
        const old = session.turns.findIndex(turn => turn.id === update.turn.id);
        if (old >= 0 && session.turns[old].state !== 'streaming') return;
        if (old >= 0) session.turns[old] = update.turn;
        else session.turns.push(update.turn);
        const turn = update.turn;
        if (turn.state !== 'streaming') clearPermission(id);
        if (turn.agentVersion !== 1) status.textContent = turn.state === 'streaming' ? '正在回复…' : '';
        else if (run.waiting && (turn.state !== 'streaming' || turn.reply || turn.speeches?.some(s => s.text))) {
          run.waiting = false;
          status.textContent = '';
        }
        render();
      };
      const result = retryOf && !options ? await discussion.ask(id, text, retryOf, onUpdate) :
        await discussion.ask(id, text, retryOf, onUpdate, options);
      if (result.recallOffer) {
        if (session?.id === id && generation === version && !panel.hidden)
          offerRecall(text, options, result.recallOffer);
        else releaseRecall(id, result.recallOffer.token);
        return;
      }
      if (session?.id === id) {
        session = result;
        companions.restore(companionSettings, session.turns);
        const last = result.turns.at(-1);
        if (generation === version && last?.suggestion && !panel.hidden) suggestionId = last.id;
      }
      if (generation === version && documentId === owner && !panel.hidden) {
        const records = await discussion.list(owner);
        if (generation === version) renderHistory(records);
      }
    } catch (error) {
      if (session?.id === id) {
        status.textContent = error.message;
        if (!retryOf && !options?.accept && !prompt.value && session.turns.length === previousCount)
          prompt.value = text;
      }
    } finally {
      clearPermission(id);
      running.delete(id);
      if (session?.id === id) {
        render();
        if (pendingRecall) {
          messages.scrollTop = messages.scrollHeight;
          pendingRecall.card.querySelector('h3').focus();
        }
      }
    }
  }

  messages.addEventListener('click', event => {
    const link = event.target.closest('.discussion-reply a');
    if (!link) return;
    event.preventDefault();
    void window.readingAssistant.library.openLink(link.href).catch(error => { status.textContent = error.message; });
  });
  closeButton.addEventListener('click', () => close());
  deleteButton.addEventListener('click', async () => {
    if (!session?.id) return;
    const target = { id: session.id, document: session.document };
    deleteTarget = target;
    impact.hidden = true;
    impact.replaceChildren();
    deletionSelection = undefined;
    deleteConfirm.disabled = Boolean(reflection);
    const markOnly = session.anchor.highlighted && !session.turns.length;
    document.querySelector('#delete-discussion-title').textContent = markOnly ? '删除这处标记？' : '删除这条讨论？';
    document.querySelector('#delete-discussion-description').textContent = markOnly ? '这处高亮将从原文移除。' :
      localOnly ? '将删除本机的整条讨论及原文标记。' :
      '将删除本机的整条讨论及原文标记，并同步删除个人知识库中对应的讨论记录和提炼观点。';
    if (!markOnly) {
      document.querySelector('#delete-discussion-description').textContent += '本机保存的质量标注也会移除。';
    }
    deleteConfirm.textContent = markOnly ? '删除标记' : '删除讨论';
    const excerpt = session.turns[0]?.question || session.anchor.text;
    document.querySelector('#delete-discussion-name').textContent = excerpt ?
      excerpt.slice(0, 120) + (excerpt.length > 120 ? '…' : '') : '全文讨论';
    deleteError.hidden = true;
    deleteDialog.showModal();
    deleteCancel.focus();
    if (!reflection) return;
    try {
      const details = await window.readingAssistant.reflection.impact(target.id);
      if (deleteTarget !== target || !deleteDialog.open) return;
      deletionSelection = deletionChoices(impact, details);
      deleteConfirm.disabled = false;
    } catch (error) {
      if (deleteTarget !== target || !deleteDialog.open) return;
      deleteError.textContent = '无法核对关联记录，请取消后重试。' + error.message;
      deleteError.hidden = false;
    }
  });
  deleteCancel.addEventListener('click', () => deleteDialog.close());
  deleteDialog.addEventListener('cancel', event => { if (deleting) event.preventDefault(); });
  deleteDialog.addEventListener('close', () => {
    if (deleteDialog.open) return;
    deleteTarget = deletionSelection = undefined;
    impact.replaceChildren();
  });
  deleteConfirm.addEventListener('click', () => void removeDiscussion());
  deletionRetry.addEventListener('click', async () => {
    if (!deleted?.jobId) return;
    deletionRetry.disabled = true;
    status.textContent = '';
    try {
      syncState = await sync.retry(deleted.jobId);
      renderDeletion();
      window.dispatchEvent(new Event('reading-sync-refresh'));
    } catch (error) {
      status.textContent = error.message;
    } finally {
      deletionRetry.disabled = false;
    }
  });
  deletionLink.addEventListener('click', () => {
    const url = syncState?.jobs.find(job => job.id === deleted?.jobId)?.receipt?.url;
    if (url) void window.readingAssistant.library.openLink(url).catch(error => { status.textContent = error.message; });
  });
  document.querySelector('#discussion-shade').addEventListener('click', () => close());
  origin.addEventListener('click', () => {
    if (!session) return;
    const source = { kind: 'library', document: session.document, ...session.anchor, discussionId: session.id };
    close(false);
    void goToSource(source);
  });
  history.addEventListener('change', async () => {
    if (!history.value) return;
    const version = ++generation;
    try {
      await showSession(history.value, version);
    } catch (error) {
      if (generation !== version) return;
      history.value = session?.id || '';
      status.textContent = error.message;
      render();
    }
  });
  fullDocument.addEventListener('click', () => void open({ anchor: { scope: 'document' } }));
  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = prompt.value.trim();
    if (!text || !session || ask.disabled) return;
    const options = companions.request();
    if (!options) return;
    prompt.value = '';
    void send(text, undefined, options);
  });
  cancel.addEventListener('click', () => {
    const run = running.get(session?.id);
    if (!run || run.stopped) return;
    const id = session.id;
    run.stopped = true;
    clearPermission(id);
    status.textContent = '';
    void discussion.cancel(id).catch(error => {
      run.stopped = false;
      if (session?.id === id) status.textContent = error.message;
    });
  });
  offerArchive.addEventListener('click', async () => {
    if (!session || changingArchive) return;
    const id = session.id;
    try {
      const next = await discussion.propose(id);
      if (session?.id === id) {
        session = next;
        renderArchive();
      }
    } catch (error) {
      status.textContent = error.message;
    }
  });
  archiveApprove.addEventListener('click', () => void respondArchive(true));
  expandViewpoint?.addEventListener('click', async () => {
    const id = session?.proposal?.jobId;
    if (!id || !writing?.fromViewpoint || expandViewpoint.disabled) return;
    expandViewpoint.disabled = true;
    try {
      await writing.fromViewpoint(id, () => session?.proposal?.jobId === id && !panel.hidden);
    } catch (error) {
      if (session?.proposal?.jobId === id) status.textContent = error.message;
    } finally {
      expandViewpoint.disabled = false;
    }
  });
  archiveDecline.addEventListener('click', () => void respondArchive(false));
  archiveLink.addEventListener('click', () => {
    const url = syncState?.jobs.find(item => item.id === session?.proposal?.jobId)?.receipt?.url;
    if (url) void window.readingAssistant.library.openLink(url).catch(error => { status.textContent = error.message; });
  });
  window.addEventListener('reading-sync-status', event => {
    syncState = event.detail;
    renderArchive();
    renderDeletion();
  });

  return {
    open,
    close,
    collapse: layout.collapse,
    get visible() { return !panel.hidden; },
    /** 点击引用时继续显示原会话，正常选书时关闭讨论。 */
    setDocument(item, keepThread = false) {
      generation += 1;
      documentId = item?.id;
      openButton.disabled = !documentId;
      if (pendingRecall) {
        discardRecall();
        render();
      }
      if (keepThread) return;
      localOnly = item?.kind === 'epub';
      close(false);
      session = undefined;
      deleted = undefined;
      status.textContent = '';
      historyControl.hidden = true;
      render();
    },
  };
}
