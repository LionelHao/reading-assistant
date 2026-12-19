import { renderDiscussionReply } from './discussion-markdown.js';
import { groupChoices } from './reflection-fields.js';

const states = {
  pending: '等候发言',
  streaming: '正在回复…',
  complete: '已完成',
  cancelled: '已停止',
  failed: '生成失败',
  interrupted: '已中断',
};

// 仅把正文中的编号变成按钮。保留原字形，不把代码块、链接或模型给出的 URL 当成引用位置。
function linkCitations(reply, open) {
  const walker = document.createTreeWalker(reply, window.NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    if (!walker.currentNode.parentElement.closest('a, code, pre')) nodes.push(walker.currentNode);
  }
  for (const node of nodes) {
    const text = node.data;
    const parts = [];
    let start = 0;
    for (const match of text.matchAll(/(?:[\[［][0-9０-９]+[\]］]|【[0-9０-９]+】)/gu)) {
      const button = document.createElement('button');
      button.className = 'discussion-citation';
      button.type = 'button';
      button.textContent = match[0];
      const number = Number(match[0].slice(1, -1).normalize('NFKC'));
      button.addEventListener('click', () => {
        if (button.isConnected) open(number);
      });
      parts.push(text.slice(start, match.index), button);
      start = match.index + match[0].length;
    }
    if (parts.length) node.replaceWith(...parts, text.slice(start));
  }
}

function appendReply(node, text, open) {
  if (!text) return;
  const reply = document.createElement('div');
  reply.className = 'discussion-reply';
  reply.innerHTML = renderDiscussionReply(text);
  if (open) linkCitations(reply, open);
  node.append(reply);
}

/** 使用发言当时保存的署名。兼容旧版的合并回复不与结构化消息重复显示。 */
export function appendDiscussionMessages(node, turn, turns, { onReply, openCitation, preview }) {
  const question = document.createElement('p');
  if (turn.action !== 'recall' && (turn.acceptedFrom || turn.action)) {
    question.className = 'companion-action';
    question.textContent = turn.action === 'web' ? '已同意联网查证原问题' : '已邀请伙伴回应原问题';
  } else {
    question.className = 'discussion-question';
    question.textContent = turn.question;
  }
  node.append(question);
  if (turn.action === 'recall') {
    const note = document.createElement('p');
    note.className = 'companion-action';
    note.textContent = '已同意本轮回看过往讨论';
    node.append(note);
  }
  if (!turn.speeches?.length) {
    appendReply(node, turn.reply);
    if (turn.state === 'failed' || (turn.state === 'complete' && turn.reply?.trim()))
      onReply?.({ section: node, failed: turn.state === 'failed' });
    return;
  }
  for (const speech of turn.speeches) {
    const active = turn.agentVersion === 1 && turn.state === 'streaming';
    if (active && !speech.text && ['pending', 'streaming'].includes(speech.state)) continue;
    const section = document.createElement('section');
    section.className = 'companion-speech';
    const header = document.createElement('header');
    const name = document.createElement('strong');
    name.textContent = speech.name;
    name.dataset.speaker = speech.partnerId || '';
    header.append(name);
    if (speech.phase === 'response') {
      const firstRound =
        speech.replyTo && turn.retryOf
          ? turns.find((row) => row.speeches?.some((item) => item.id === speech.replyTo))?.speeches
          : turn.speeches;
      const target = firstRound?.find(
        (item) => item.phase === 'first' && item.partnerId !== speech.partnerId,
      );
      header.append(target ? '回应' + target.name : '回应对方');
    }
    const status = document.createElement('span');
    if (!active || speech.state !== 'streaming')
      status.textContent =
        speech.state === 'pending' && turn.state !== 'streaming' ? '未执行' : states[speech.state];
    header.append(status);
    section.append(header);
    appendReply(section, speech.text, turn.agentVersion === 1
      ? number => openCitation(turn, speech, number) : undefined);
    if (preview && preview.turn === turn.id && preview.speech === speech.id) section.append(preview.card);
    node.append(section);
    const failed = turn.state === 'failed' && speech.state === 'failed';
    if (failed || (speech.state === 'complete' && speech.text?.trim()))
      onReply?.({ section, speech, status, failed });
  }
}

export function workPermissionCard(decide) {
  const card = document.createElement('section');
  card.className = 'companion-suggestion work-permission';
  card.setAttribute('aria-labelledby', 'work-permission-question');
  const question = document.createElement('p');
  question.id = 'work-permission-question';
  question.tabIndex = -1;
  question.textContent = '你关闭了工作笔记的主动查阅。本次提问可以查阅这台 Mac 已授权的全部工作笔记，相关摘录会提供给所选模型。是否允许？';
  const detail = document.createElement('p');
  detail.textContent = '其中可能包含敏感项目。允许后只在本次提问中查阅，已取得的摘录可在本场讨论中继续使用。';
  card.append(question, detail);
  for (const [label, allowed] of [['仅本次允许', true], ['不允许', false]]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => decide(allowed));
    card.append(button);
  }
  return card;
}

/** 只显示本次原问与本机找到的书名、时间和轮次。凭证和往期原话不进页面。 */
export function recallCard(text, offer, decide) {
  const card = document.createElement('section');
  card.className = 'discussion-recall';
  card.setAttribute('aria-labelledby', 'recall-heading');
  const question = document.createElement('p');
  question.className = 'discussion-question';
  question.textContent = text;
  const heading = document.createElement('h3');
  heading.id = 'recall-heading';
  heading.setAttribute('aria-describedby', 'recall-record recall-note');
  heading.tabIndex = -1;
  const groups = offer.groups?.length ? groupChoices(offer.groups) : undefined;
  heading.textContent = groups ? '这次想回看哪些讨论？' : '有一场讨论可能相关，要回看吗？';
  const record = document.createElement('div');
  record.id = 'recall-record';
  if (groups) {
    record.append(groups.list);
  } else {
    record.className = 'recall-record';
    const book = document.createElement('strong');
    book.textContent = offer.title;
    record.append(book);
    for (const { date, round } of offer.rounds) {
      const row = document.createElement('span');
      row.textContent = `${date} · 第 ${round} 轮`;
      record.append(row);
    }
  }
  const note = document.createElement('p');
  note.id = 'recall-note';
  note.className = 'recall-note';
  note.textContent = `同意后，本轮模型会收到${groups ? '所选讨论的' : ''}问答片段，供${offer.partners.join('、')}参考。回复按现有设置保存和同步。`;
  const actions = document.createElement('div');
  actions.className = 'discussion-actions';
  for (const [label, approved] of [
    ['同意回看', true],
    ['只聊这次', false],
    ['返回修改', undefined],
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    if (approved) {
      button.className = 'primary';
      if (groups) {
        button.disabled = true;
        groups.list.addEventListener('change', () => {
          const count = groups.values().length;
          button.disabled = count < 1 || count > 3;
        });
      }
    }
    button.addEventListener('click', () => decide(approved, groups && (approved ? groups.values() : [])));
    actions.append(button);
  }
  card.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    event.preventDefault();
    decide();
  });
  card.append(question, heading, record, note, actions);
  return card;
}

export function appendSuggestion(node, turn, picker, accept, dismiss) {
  const proposal = turn.suggestion;
  const web = proposal?.kind === 'web';
  const partner = proposal?.kind === 'invite' && picker.profile(proposal.partnerId);
  if (!web && !partner) return;
  const card = document.createElement('aside');
  card.className = 'companion-suggestion';
  const reason = document.createElement('p');
  reason.textContent = proposal.reason;
  card.append(reason);
  const yes = document.createElement('button');
  yes.type = 'button';
  yes.className = 'primary';
  yes.textContent = web ? '同意联网查证' : `请${partner.name}回应一次`;
  const no = document.createElement('button');
  no.type = 'button';
  no.textContent = web ? '不联网' : '先不请';
  const input = document.createElement('input');
  if (web) {
    const label = document.createElement('label');
    label.textContent = '将发给 DeepSeek 的公开搜索词，可修改';
    input.type = 'text';
    input.spellcheck = false;
    input.maxLength = 128;
    input.value = proposal.query;
    input.addEventListener('input', () => {
      yes.disabled = !input.value.trim();
    });
    label.append(input);
    card.append(label);
  }
  yes.addEventListener('click', () => {
    if (web && !input.value.trim()) return;
    accept({ accept: turn.id, ...(web && { query: input.value.trim() }) });
  });
  no.addEventListener('click', dismiss);
  card.append(yes, no);
  node.append(card);
}
