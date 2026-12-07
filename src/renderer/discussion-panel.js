import { citationNumbers } from '../shared/citations.js';
import { renderDiscussionReply } from './discussion-markdown.js';

const discussion = window.readingAssistant.discussion;
const openButton = document.querySelector('#open-discussion');
const fullDocument = document.querySelector('#discuss-document');
const closeButton = document.querySelector('#close-discussion');
const panel = document.querySelector('#discussion-panel');
const history = document.querySelector('#discussion-history');
const historyControl = document.querySelector('#discussion-history-control');
const quote = document.querySelector('#discussion-anchor');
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

/** 让历史讨论和当前选区共用同一对话面板。 */
export function createDiscussionPanel({ openSource, onVisibility, onChanged, sameAnchor }) {
  let documentId;
  let trigger;
  let creating = false;
  let session;
  let generation = 0;
  const running = new Set();
  let syncState;
  let focusedArchive;
  let changingArchive = false;
  let deleting = false;
  let deleteTarget;
  let deleted;

  /** 排版模型回复，并用保存的来源编号生成可回查的引用卡片。 */
  function renderTurn(turn) {
    const node = document.createElement('section');
    node.className = 'discussion-turn';
    const question = document.createElement('p');
    question.className = 'discussion-question';
    question.textContent = turn.question;
    node.append(question);
    if (turn.reply) {
      const reply = document.createElement('div');
      reply.className = 'discussion-reply';
      reply.innerHTML = renderDiscussionReply(turn.reply);
      node.append(reply);
    }

    if (turn.sources.length && turn.reply) {
      const cited = citationNumbers(turn.reply);
      const references = document.createElement('div');
      references.className = 'discussion-sources';
      for (const source of turn.sources) {
        if (!cited.has(source.number) && !(turn.state === 'complete' && !cited.size)) continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'discussion-source';
        const location = source.page ? ` · 第 ${source.page} 页` : source.locator ? ` · ${source.locator}` : '';
        button.textContent = `${cited.has(source.number) ? '[' + source.number + ']' : '查阅'} ${source.title}${location}`;
        button.title = source.text;
        button.addEventListener('click', () => void goToSource(source));
        references.append(button);
      }
      node.append(references);
    }
    const lookups = (turn.lookups || []).flatMap(lookup => [
      lookup.shelfMatches === null ? '' : `书架候选 ${lookup.shelfMatches} 条`,
      lookup.projectMatches === null ? '' : `项目笔记候选 ${lookup.projectMatches} 条`,
      typeof lookup.subjectMatches === 'number' ? `同时涉及主体与待核查事实 ${lookup.subjectMatches} 条` : '',
    ]).filter(Boolean);
    const coverage = turn.chapterCoverage;
    const chapterDetail = coverage && [
      `章节摘要覆盖 ${coverage.summarized.length} / ${coverage.total}`,
      coverage.missing.length ? `待提炼 ${coverage.missing.join('、')}` : '',
    ].filter(Boolean).join(' · ');
    if (turn.searchNote || states[turn.state] || turn.truncated || lookups.length || chapterDetail) {
      const detail = document.createElement('p');
      detail.className = 'discussion-detail';
      detail.textContent = [states[turn.state], turn.error, ...new Set(lookups), turn.searchNote, chapterDetail,
        turn.truncated ? '回复达到长度上限' : ''].filter(Boolean).join(' · ');
      node.append(detail);
    }
    if (['failed','cancelled','interrupted'].includes(turn.state)) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = '重试';
      retry.disabled = running.has(session.id);
      retry.addEventListener('click', () => void send(turn.question, turn.id));
      node.append(retry);
    }
    return node;
  }

  /** 同步显示当前会话，并在本来位于末尾时随流式内容更新。 */
  function render() {
    const follow = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 120;
    const previousScroll = messages.scrollTop;
    const hasQuote = Boolean(session?.anchor.text);
    quote.hidden = !hasQuote;
    origin.hidden = !hasQuote;
    fullDocument.hidden = Boolean(session);
    form.hidden = !session;
    quote.textContent = hasQuote ? (session.anchor.page ? '第 ' + session.anchor.page + ' 页 · ' : '') + session.anchor.text : '';
    panel.querySelector('h2').textContent = hasQuote ? '选区讨论' : session ? '全文讨论' : '讨论历史';
    prompt.placeholder = hasQuote ? '围绕这段原文提问' : '围绕整份资料提问';
    const active = session && running.has(session.id);
    ask.disabled = creating || Boolean(active);
    cancel.hidden = !active;
    const markOnly = session?.anchor.highlighted && !session.turns.length;
    deleteButton.hidden = !session?.id || (!session.turns.length && !markOnly);
    deleteButton.textContent = markOnly ? '删除标记…' : '删除讨论…';
    deleteButton.disabled = deleting || creating || Boolean(active);
    messages.replaceChildren(...(session?.turns || []).map(renderTurn));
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
    if (deleting || !deleteTarget) return;
    const { id, document: owner } = deleteTarget;
    deleting = deleteCancel.disabled = deleteConfirm.disabled = true;
    deleteError.hidden = true;
    try {
      deleted = await discussion.remove(id);
    } catch (error) {
      deleteError.textContent = error.message;
      deleteError.hidden = false;
      return;
    } finally {
      deleting = deleteCancel.disabled = deleteConfirm.disabled = false;
    }
    deleteDialog.close();
    onChanged(owner);
    if (session?.id === id) session = undefined;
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
    archive.hidden = !offered && !approved;
    offerArchive.hidden = !session?.turns.length || Boolean(offered) || running.has(session?.id);
    archiveApprove.hidden = archiveDecline.hidden = !offered;
    archiveLink.hidden = true;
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
  async function showSession(id, version = ++generation) {
    const saved = await discussion.get(id);
    if (generation !== version) return;
    session = saved;
    prompt.value = '';
    history.value = session.id;
    status.textContent = '';
    render();
    messages.scrollTop = messages.scrollHeight;
  }

  function close(restoreFocus = true) {
    if (panel.hidden) return;
    generation += 1;
    panel.hidden = true;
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
    const owner = documentId;
    const version = ++generation;
    deleted = undefined;
    trigger = from;
    panel.hidden = false;
    openButton.setAttribute('aria-expanded', 'true');
    onVisibility(true);
    session = undefined;
    prompt.value = '';
    historyControl.hidden = true;
    status.textContent = '正在读取讨论…';
    render();
    fullDocument.hidden = true;
    closeButton.focus();
    try {
      const records = await discussion.list(owner);
      if (generation !== version) return;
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
        status.textContent = '发出第一条问题后，原文会留下讨论标记。';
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
  async function send(text, retryOf) {
    if (!session || !text.trim() || creating || running.has(session.id)) return;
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
    let recorded = sentSession.turns.length > 0;
    running.add(id);
    if (session?.id === id) {
      status.textContent = '正在读取当前资料…';
      render();
    }
    try {
      const result = await discussion.ask(id, text, retryOf, update => {
        if (update.type === 'turn' && !recorded) {
          recorded = true;
          onChanged(owner);
        }
        if (session?.id !== id) return;
        if (update.type === 'progress') {
          status.textContent = update.message;
          return;
        }
        const old = session.turns.findIndex(turn => turn.id === update.turn.id);
        if (old >= 0) session.turns[old] = update.turn;
        else session.turns.push(update.turn);
        status.textContent = update.turn.state === 'streaming' ? '正在回复…' : '';
        render();
      });
      if (session?.id === id) session = result;
      if (generation === version && documentId === owner && !panel.hidden) {
        const records = await discussion.list(owner);
        if (generation === version) renderHistory(records);
      }
    } catch (error) {
      if (session?.id === id) status.textContent = error.message;
    } finally {
      running.delete(id);
      if (session?.id === id) render();
    }
  }

  messages.addEventListener('click', event => {
    const link = event.target.closest('.discussion-reply a');
    if (!link) return;
    event.preventDefault();
    void window.readingAssistant.library.openLink(link.href).catch(error => { status.textContent = error.message; });
  });
  closeButton.addEventListener('click', () => close());
  deleteButton.addEventListener('click', () => {
    if (!session?.id) return;
    deleteTarget = session;
    const markOnly = session.anchor.highlighted && !session.turns.length;
    document.querySelector('#delete-discussion-title').textContent = markOnly ? '删除这处标记？' : '删除这条讨论？';
    document.querySelector('#delete-discussion-description').textContent = markOnly ? '这处高亮将从原文移除。' :
      '将删除本机的整条讨论及原文标记，并同步删除个人知识库中对应的讨论记录和提炼观点。';
    deleteConfirm.textContent = markOnly ? '删除标记' : '删除讨论';
    const excerpt = session.turns[0]?.question || session.anchor.text;
    document.querySelector('#delete-discussion-name').textContent = excerpt ?
      excerpt.slice(0, 120) + (excerpt.length > 120 ? '…' : '') : '全文讨论';
    deleteError.hidden = true;
    deleteDialog.showModal();
    deleteCancel.focus();
  });
  deleteCancel.addEventListener('click', () => deleteDialog.close());
  deleteDialog.addEventListener('cancel', event => { if (deleting) event.preventDefault(); });
  deleteDialog.addEventListener('close', () => { deleteTarget = undefined; });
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
  history.addEventListener('change', () => {
    if (history.value) void showSession(history.value).catch(error => { status.textContent = error.message; });
  });
  fullDocument.addEventListener('click', () => void open({ anchor: { scope: 'document' } }));
  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = prompt.value.trim();
    if (!text || !session || creating || running.has(session.id)) return;
    prompt.value = '';
    void send(text, undefined);
  });
  cancel.addEventListener('click', () => {
    if (session) void discussion.cancel(session.id).catch(error => { status.textContent = error.message; });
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
    get visible() { return !panel.hidden; },
    /** 点击引用时继续显示原会话，正常选书时关闭讨论。 */
    setDocument(item, keepThread = false) {
      generation += 1;
      documentId = item?.id;
      openButton.disabled = !documentId;
      if (keepThread) return;
      close(false);
      session = undefined;
      deleted = undefined;
      status.textContent = '';
      historyControl.hidden = true;
      render();
    },
  };
}
