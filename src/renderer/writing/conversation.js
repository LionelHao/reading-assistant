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

function message(turn, { work, locked, change, ask }) {
  const section = element('section', 'writing-turn');
  if (turn.selection) section.append(element('blockquote', 'writing-quote', turn.selection.text));
  const question = turn.question || actions[turn.action];
  section.append(element('p', 'writing-author', question));
  const reply = element('div', 'discussion-reply');
  if (turn.state === 'complete') reply.innerHTML = renderDiscussionReply(turn.reply);
  else {
    reply.classList.add('writing-partial');
    reply.textContent = turn.reply;
  }
  section.append(element('strong', 'writing-speaker', turn.name), reply);
  const current = turn.version === work.version;
  if (turn.state !== 'complete') {
    section.append(
      element('small', 'writing-muted', [stateLabel[turn.state], turn.error].filter(Boolean).join(' · ')),
    );
    if (current && turn.state !== 'streaming' && (!locked || turn.action === 'discuss')) {
      section.append(
        button('重试', () =>
          ask({
            retryOf: turn.id,
            question: turn.question,
            action: turn.action,
            partnerId: turn.partnerId,
            ...(turn.selection ? { selection: turn.selection } : {}),
          }),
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
          button('采纳修改', () => change('apply', turn.id), 'primary'),
        ),
      );
  }
  return section;
}

export function renderConversation(
  chat,
  { list, quality, work, locked, form, roster, choose, close, change, ask, cancel },
) {
  const side = Boolean(work?.body.trim());
  const stream = element('div', 'writing-partial');
  const indicator = element('strong', 'writing-speaker');
  const live = element('section', 'writing-turn');
  const stop = button('停止生成', () => cancel());
  stop.id = 'writing-stop';
  stop.hidden = true;
  const author = element('p', 'writing-author');
  live.append(author, indicator, stream);
  live.hidden = true;
  const actionsPanel = element('div', 'writing-compose');
  const question = element('textarea');
  question.id = 'writing-question';
  question.setAttribute('aria-label', '写作讨论');
  question.rows = side ? 3 : 4;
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
    const option = element('option', '', '@ ' + partner.name);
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
    'primary',
  );
  send.id = 'writing-send';
  const draft = button('生成初稿', () => submit('draft'));
  draft.id = 'writing-draft';
  const footer = element('div', 'writing-line');
  const commands = row(send);
  if (!side) commands.prepend(draft);
  footer.append(picker, commands);
  if (form.selection) {
    const quote = element('blockquote', 'writing-quote', form.selection.text);
    const clear = button('取消选文', () => choose(undefined, 'discuss'));
    const options = row();
    for (const action of locked ? ['discuss'] : ['discuss', 'suggest', 'rewrite']) {
      const option = button(actions[action], () => choose(form.selection, action));
      option.setAttribute('aria-pressed', String(form.action === action));
      option.disabled =
        action === 'rewrite' && (!form.selection.exact || protectedSelection(work, form.selection));
      options.append(option);
    }
    actionsPanel.append(quote, row(options, clear));
    if (!form.selection.exact)
      actionsPanel.append(element('small', '', '这段选文跨越了排版标记，只能讨论或手动改稿。'));
    if (form.action === 'rewrite')
      actionsPanel.append(element('small', '', '生成完成后将直接替换上方选文，可以撤销。'));
  }
  question.placeholder =
    form.action !== 'discuss'
      ? '希望怎样改写？也可以留空。'
      : side
        ? '想和伙伴讨论什么？'
        : '把一个念头、一个场景，或还没想清楚的问题写在这里……';
  actionsPanel.append(question, footer);
  if (!roster?.profiles.length)
    actionsPanel.append(
      element('small', 'writing-error', '暂时没有可用伙伴。可先直接写，或回到书架检查设置。'),
    );
  function update() {
    form.text = question.value;
    form.partnerId = picker.value;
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
  if (side) header.append(element('strong', '', form.selection ? '划线讨论' : '讨论全文'));
  header.append(quality.toggle);
  if (side) header.append(button('返回正文', close));
  const intro = element('div', 'writing-intro');
  if (!work?.turns.length && !side) {
    intro.append(element('h1', '', '想写点什么？'), element('p', '', '先和伙伴聊聊，等你想好了再起稿。'));
    list.append(intro);
  }
  const replies = [];
  for (const [index, turn] of (work?.turns || []).entries()) {
    const section = message(turn, { work, locked, change, ask });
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
        stream.textContent = reply;
        if (follow) list.scrollTop = list.scrollHeight;
      };
    },
  };
}
