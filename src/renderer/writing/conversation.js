import { highlightUI, highlightEntry } from '../highlights/workspace.js';
import { bindSource } from '../highlights/sources.js';
import { element, button } from '../reflection-fields.js';
import { renderDiscussionReply } from '../discussion-markdown.js';
import { protectedSelection } from './editor.js';
import { row } from './dialogs.js';

const stateLabel = {
  failed: '生成失败',
  cancelled: '已停止',
  interrupted: '上次生成中断',
  truncated: '未生成完',
  streaming: '正在生成…',
};
const actions = { discuss: '讨论', draft: '生成初稿', suggest: '建议改写', rewrite: '直接改写' };

function message(turn, { work, locked, change, ask, markdownPartials }) {
  const section = element('section', 'writing-turn');
  if (turn.selection) section.append(element('blockquote', 'writing-quote', turn.selection.text));
  const question = turn.question || actions[turn.action];
  section.append(element('p', 'writing-author', question));
  const reply = element('div', 'discussion-reply');
  if (turn.state === 'complete' || markdownPartials) {
    reply.innerHTML = renderDiscussionReply(turn.reply, { cjkEmphasis: markdownPartials });
  } else {
    reply.classList.add('writing-partial');
    reply.textContent = turn.reply;
  }
  const speaker = element('strong', 'writing-speaker', turn.name);
  speaker.dataset.speaker = turn.partnerId || '';
  section.append(speaker, reply);
  const where = { sourceId: work.id, turnId: turn.id, title: work.title };
  if (turn.question)
    bindSource(section.querySelector('.writing-author'), { ...where, kind: 'mine', author: '我' });
  if (turn.reply && turn.state !== 'streaming')
    bindSource(reply, { ...where, kind: 'reply', author: turn.name || '写作伙伴' });
  const current = turn.version === work.version;
  if (turn.state !== 'complete') {
    section.append(
      element('small', 'writing-muted', [stateLabel[turn.state], turn.error].filter(Boolean).join(' · ')),
    );
    if (current && turn.state !== 'streaming' && (!locked || turn.action === 'discuss')) {
      section.append(
        button(
          '重试',
          () =>
            ask({
              retryOf: turn.id,
              question: turn.question,
              action: turn.action,
              partnerId: turn.partnerId,
              ...(turn.selection ? { selection: turn.selection } : {}),
            }),
          'ui-icon-retry',
        ),
      );
    }
  } else if (turn.applied || turn.rejected) {
    section.append(element('small', '', '已' + (turn.applied ? '应用修改' : '保留原文')));
  } else if (turn.action === 'suggest' && turn.selection) {
    const anchor = turn.selection;
    const canApply =
      !locked &&
      current &&
      anchor.exact &&
      work.body.slice(anchor.start, anchor.end) === anchor.text &&
      !protectedSelection(work, anchor);
    if (!canApply)
      section.append(element('small', '', '原文已变化、受保护或不能精确定位。可复制建议后手动编辑。'));
    else
      section.append(
        row(
          button('保留原文', () => change('reject', turn.id)),
          button('采纳修改', () => change('apply', turn.id), 'primary ui-icon-check'),
        ),
      );
  }
  return section;
}

export function renderConversation(
  chat,
  { list, sizeToggle, quality, work, locked, form, roster, choose, close, change, ask, cancel },
) {
  const side = Boolean(work?.body.trim());
  const markdownPartials = chat.hasAttribute('data-markdown-partials');
  const stream = element('div', markdownPartials ? 'discussion-reply' : 'writing-partial');
  const indicator = element('strong', 'writing-speaker');
  const live = element('section', 'writing-turn');
  const stop = button('停止生成', () => cancel(), 'ui-icon-stop-generation');
  stop.id = 'writing-stop';
  stop.hidden = true;
  const author = element('p', 'writing-author');
  live.append(author, indicator, stream);
  live.hidden = true;
  const actionsPanel = element('div', 'writing-compose');
  const question = element('textarea');
  question.id = 'writing-question';
  question.setAttribute('aria-label', '写作讨论');
  question.rows = 2;
  question.maxLength = 12000;
  question.value = form.text;
  const picker = element('select');
  picker.id = 'writing-partner';
  picker.setAttribute('aria-label', '写作伙伴');
  const selected =
    form.partnerId ??
    work?.turns.findLast((t) => t.state === 'complete')?.partnerId ??
    roster?.preferences.defaultId;
  for (const partner of roster?.profiles || []) {
    const option = element('option', '', partner.name);
    option.value = partner.id;
    option.title = partner.description || '';
    picker.append(option);
  }
  picker.value = selected || '';
  if (!picker.value) {
    const missing = element('option', '', '选择伙伴');
    missing.value = '';
    missing.disabled = true;
    picker.prepend(missing);
    picker.value = '';
  }
  function submit(action) {
    ask({
      action,
      partnerId: picker.value,
      question: question.value.trim(),
      ...(form.selection ? { selection: form.selection } : {}),
    });
  }
  const send = button(
    form.action === 'discuss' ? '发送' : actions[form.action],
    () => submit(form.action),
    'primary ui-icon-send',
  );
  send.id = 'writing-send';
  const draft = button('生成初稿', () => submit('draft'), 'ui-icon-start-writing');
  draft.id = 'writing-draft';
  const partner = element('span', 'writing-picker');
  partner.append(picker);
  const commands = element('div', 'writing-row writing-commands');
  commands.append(send);
  if (!side) commands.prepend(draft);
  if (form.selection) {
    const quote = element('blockquote', 'writing-quote', form.selection.text);
    quote.tabIndex = 0;
    quote.setAttribute('aria-label', '选中的稿件原文');
    const clear = button('取消选文', () => choose(undefined, 'discuss'), 'ui-icon-close');
    const selection = element('div', 'writing-excerpt');
    const options = row();
    for (const action of locked ? ['discuss'] : ['discuss', 'suggest', 'rewrite']) {
      const option = button(actions[action], () => choose(form.selection, action));
      option.setAttribute('aria-pressed', String(form.action === action));
      option.disabled =
        action === 'rewrite' && (!form.selection.exact || protectedSelection(work, form.selection));
      options.append(option);
    }
    selection.append(quote, row(options, clear));
    if (!form.selection.exact)
      selection.append(element('small', '', '这段选文跨越了排版标记，只能讨论或手动改稿。'));
    if (form.action === 'rewrite')
      selection.append(element('small', '', '生成完成后将直接替换上方选文，可以撤销。'));
    actionsPanel.append(selection);
  }
  question.placeholder =
    form.action !== 'discuss'
      ? '希望怎样改写？也可以留空。'
      : side
        ? '想和伙伴讨论什么？'
        : '把一个念头、一个场景，或还没想清楚的问题写在这里……';
  const composer = element('div', 'writing-input');
  composer.append(partner, question, commands);
  if (work?.id && highlightUI()) {
    const entry = highlightEntry('discussion', work.id);
    entry.lastElementChild.before(highlightUI().chat.existing(work.id, question, () => picker.value));
    actionsPanel.append(entry);
  }
  actionsPanel.append(composer);
  if (!roster?.profiles.length)
    composer.append(element('small', 'writing-error', '暂时没有可用伙伴。可先直接写，或回到书架检查设置。'));
  function update() {
    form.text = question.value;
    form.partnerId = picker.value;
    partner.dataset.speaker = picker.value;
    send.disabled = !picker.value || (!form.text.trim() && form.action === 'discuss');
    draft.disabled = !picker.value || !(form.text.trim() || work?.idea || work?.turns.length);
  }
  picker.onchange = question.oninput = update;
  update();
  question.onkeydown = (event) => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && !event.shiftKey) {
      event.preventDefault();
      send.click();
    }
  };
  const header = element('div', 'writing-line writing-chat-header');
  const title = side ? (form.selection ? '划线讨论' : '讨论全文') : '共同创作';
  header.append(element('strong', '', title));
  header.append(quality.toggle);
  if (side) {
    const dismiss = button('返回正文', close, 'ui-icon-close');
    dismiss.title = '返回正文';
    dismiss.setAttribute('aria-label', '返回正文');
    header.append(sizeToggle, dismiss);
  }
  const intro = element('div', 'writing-intro');
  if (!work?.turns.length && !side) {
    intro.append(element('h1', '', '想写点什么？'), element('p', '', '先和伙伴聊聊，等你想好了再起稿。'));
    list.append(intro);
  } else if (!work.turns.length && !work.idea) {
    intro.classList.add('writing-discussion-intro');
    intro.append(
      element('h2', '', '一起读读这一稿'),
      element('p', '', form.selection ? '从选中的这段文字聊起。' : '可以聊整篇，也可以在正文中划选一句。'),
    );
    list.append(intro);
  }
  const replies = [];
  for (const [index, turn] of (work?.turns || []).entries()) {
    const section = message(turn, { work, locked, change, ask, markdownPartials });
    list.append(section);
    const failed = turn.state === 'failed';
    if (failed || (turn.state === 'complete' && turn.reply?.trim())) {
      const label = (turn.name || '写作伙伴') + ' · ' + actions[turn.action];
      replies.push({ section, turn, round: index + 1, failed, label });
    }
  }
  if (work?.idea && !work.turns.length) {
    list.append(element('blockquote', 'writing-quote', work.idea));
  }
  list.append(live);
  chat.append(header, quality.status, quality.overview, list, actionsPanel, stop);
  quality.update({ work: work?.id }, replies);
  list.scrollTop = list.scrollHeight;
  return {
    focus: () => question.focus({ preventScroll: true }),
    stream(request) {
      author.textContent = request.question || actions[request.action];
      indicator.dataset.speaker = request.partnerId || '';
      indicator.textContent = '正在准备…';
      intro.hidden = true;
      live.hidden = false;
      actionsPanel.hidden = true;
      stop.hidden = false;
      stop.focus({ preventScroll: true });
      list.scrollTop = list.scrollHeight;
      return ({ state, reply, name }) => {
        const follow = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
        indicator.textContent = name + '　' + (stateLabel[state] || '');
        if (markdownPartials) stream.innerHTML = renderDiscussionReply(reply, { cjkEmphasis: true });
        else stream.textContent = reply;
        if (follow) list.scrollTop = list.scrollHeight;
      };
    },
  };
}
