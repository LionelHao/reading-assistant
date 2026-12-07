const discussion = window.readingAssistant.discussion;
const openButton = document.querySelector('#open-discussion');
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
const archiveProjectLabel = document.querySelector('#archive-project-label');
const archiveProject = document.querySelector('#archive-project');
const archiveApprove = document.querySelector('#archive-approve');
const archiveDecline = document.querySelector('#archive-decline');
const archiveLink = document.querySelector('#archive-link');
const offerArchive = document.querySelector('#offer-archive');
const states = { failed: '生成失败', cancelled: '已停止', interrupted: '上次生成中断', streaming: '正在回复' };

/** 让历史讨论和当前选区共用同一对话面板。 */
export function createDiscussionPanel(openSource) {
  let documentId;
  let selection;
  let session;
  let generation = 0;
  const running = new Set();
  let syncState;
  let focusedArchive;
  let shownProposal;
  let changingArchive = false;

  /** 通过普通文本显示回复，点击真实编号对应的来源卡片回查。 */
  function renderTurn(turn) {
    const node = document.createElement('section');
    node.className = 'discussion-turn';
    const question = document.createElement('p');
    question.className = 'discussion-question';
    question.textContent = turn.question;
    const reply = document.createElement('p');
    reply.className = 'discussion-reply';
    reply.textContent = turn.reply;
    node.append(question);
    if (turn.reply) node.append(reply);

    if (turn.sources.length && turn.reply) {
      const cited = [...turn.reply.matchAll(/\[(\d+)\]|【(\d+)】/g)].map(match => Number(match[1] || match[2]));
      const references = document.createElement('div');
      references.className = 'discussion-sources';
      for (const source of turn.sources) {
        if (!cited.includes(source.number) && !(turn.state === 'complete' && !cited.length)) continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'discussion-source';
        const location = source.page ? ` · 第 ${source.page} 页` : source.locator ? ` · ${source.locator}` : '';
        button.textContent = `${cited.includes(source.number) ? '[' + source.number + ']' : '查阅'} ${source.title}${location}`;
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
    if (turn.searchNote || states[turn.state] || turn.truncated || lookups.length) {
      const detail = document.createElement('p');
      detail.className = 'discussion-detail';
      detail.textContent = [states[turn.state], turn.error, ...new Set(lookups), turn.searchNote,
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
    quote.hidden = !session;
    origin.hidden = !session;
    form.hidden = !session;
    quote.textContent = session?.anchor.text || '';
    const active = session && running.has(session.id);
    ask.disabled = Boolean(active);
    cancel.hidden = !active;
    messages.replaceChildren(...(session?.turns || []).map(renderTurn));
    messages.scrollTop = follow ? messages.scrollHeight : previousScroll;
    renderArchive();
  }

  /** 显示明确的授权范围和项目，已授权任务随后显示回读状态。 */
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
    archiveProjectLabel.hidden = !offered;
    archiveApprove.hidden = archiveDecline.hidden = !offered;
    archiveLink.hidden = true;
    if (offered) {
      const options = ['', ...(syncState?.projects || [])];
      if (options.join('\n') !== [...archiveProject.options].map(option => option.value).join('\n')) {
        archiveProject.replaceChildren(new Option('选择项目…', ''), ...options.slice(1).map(project => new Option(project, project)));
      }
      if (shownProposal !== proposal.id || !archiveProject.value) {
        const hint = options.find(value => value && value.toLowerCase() === proposal.projectHint.toLowerCase());
        archiveProject.value = hint || syncState?.project || '';
      }
      shownProposal = proposal.id;
      const through = session.turns.findIndex(turn => turn.id === proposal.through) + 1;
      const range = through === 1 ? '第 1 轮' : `第 1 至第 ${through} 轮`;
      archiveCaption.textContent = `将${range}讨论提炼为观点，和完整讨论一起归档。` +
        (syncState?.enabled ? '' : '请先启用知识库同步。');
      archiveApprove.disabled = changingArchive || !archiveProject.value || !syncState?.enabled;
      archiveDecline.disabled = changingArchive;
    } else if (approved) {
      const job = syncState?.jobs.find(item => item.id === proposal.jobId);
      const labels = { queued: '待处理', working: '正在处理', failed: '失败，可在知识库同步中重试', review: '待 GitHub 合入', published: '已归档' };
      archiveCaption.textContent = `${proposal.project} · ${labels[job?.status] || '待同步'}`;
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
      const next = await discussion.respond(id, session.proposal.id, archiveProject.value, approved);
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
  async function loadHistory(openLatest = false) {
    const owner = documentId;
    const version = generation;
    if (!owner) return;
    const records = await discussion.list(owner);
    if (generation !== version || documentId !== owner) return;
    history.replaceChildren(new Option('选择历史讨论…', ''), ...records.map(record =>
      new Option(record.anchor.text.slice(0, 56), record.id)));
    historyControl.hidden = records.length === 0;
    history.value = session?.id || '';
    if (!session && openLatest && records.length) await showSession(records[0].id);
  }

  /** 载入已保存的消息并恢复原始选区。 */
  async function showSession(id) {
    const version = generation;
    const saved = await discussion.get(id);
    if (generation !== version) return;
    session = saved;
    history.value = session.id;
    status.textContent = '';
    render();
    messages.scrollTop = messages.scrollHeight;
  }

  /** 新选区从原文发起，相同页及选区可以回到已有讨论。 */
  async function open() {
    if (!documentId) return;
    panel.hidden = false;
    if (session && session.document !== documentId) {
      session = undefined;
      render();
    }
    try {
      if (selection) {
        const version = generation;
        const records = await discussion.list(documentId);
        if (generation !== version) return;
        const matching = records.find(record => record.anchor.text === selection.text &&
          record.anchor.page === selection.page && Math.abs(record.anchor.scroll - selection.scroll) < 150);
        if (matching) await showSession(matching.id);
        else {
          const created = await discussion.create(documentId, selection);
          if (generation !== version) return;
          session = created;
          render();
        }
        await loadHistory();
        prompt.focus();
      } else {
        await loadHistory(true);
        if (!session) status.textContent = '在正文中圈选一段文字，就能开始讨论。';
      }
    } catch (error) {
      status.textContent = error.message;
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
    if (!session || !text.trim() || running.has(session.id)) return;
    const id = session.id;
    running.add(id);
    status.textContent = '正在读取当前资料…';
    render();
    try {
      const result = await discussion.ask(id, text, retryOf, update => {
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
    } catch (error) {
      if (session?.id === id) status.textContent = error.message;
    } finally {
      running.delete(id);
      if (session?.id === id) render();
    }
  }

  openButton.addEventListener('click', () => void open());
  closeButton.addEventListener('click', () => { panel.hidden = true; });
  origin.addEventListener('click', () => {
    if (session) void goToSource({ kind: 'library', document: session.document, ...session.anchor });
  });
  history.addEventListener('change', () => {
    if (history.value) void showSession(history.value).catch(error => { status.textContent = error.message; });
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = prompt.value.trim();
    if (!text || !session || running.has(session.id)) return;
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
  archiveProject.addEventListener('change', renderArchive);
  archiveApprove.addEventListener('click', () => void respondArchive(true));
  archiveDecline.addEventListener('click', () => void respondArchive(false));
  archiveLink.addEventListener('click', () => {
    const url = syncState?.jobs.find(item => item.id === session?.proposal?.jobId)?.receipt?.url;
    if (url) void window.readingAssistant.library.openLink(url).catch(error => { status.textContent = error.message; });
  });
  window.addEventListener('reading-sync-status', event => {
    syncState = event.detail;
    renderArchive();
  });

  return {
    /** 进入另一份资料时切换历史列表，点击引用时继续显示原会话。 */
    setDocument(item, keepThread = false) {
      generation += 1;
      documentId = item?.id;
      selection = undefined;
      openButton.textContent = '讨论';
      openButton.disabled = !documentId;
      if (keepThread) return;
      session = undefined;
      status.textContent = '';
      historyControl.hidden = true;
      panel.hidden = true;
      render();
    },
    /** 从页面选择事件更新讨论入口，不改变已打开的讨论内容。 */
    select(anchor) {
      selection = anchor;
      openButton.textContent = anchor ? '讨论选区' : '讨论';
    },
  };
}
