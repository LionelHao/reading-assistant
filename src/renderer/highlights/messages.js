import { createQualityPanel } from '../discussion-quality.js';
import { renderDiscussionReply } from '../discussion-markdown.js';
import { el, button, field, row, select, small, stack, check } from './elements.js';
import { excerpt, sourceLabel, scopes } from './model.js';
import { bindSource } from './sources.js';

function history(chat, body) {
  const { ui, thread } = chat;
  const messages = el('div', 'hl-messages');
  messages.id = 'hl-messages';
  const rated = [];
  for (const [index, t] of thread.turns.entries()) {
    const source = { sourceId: thread.id, title: thread.title, turnId: t.id };
    const question = el('p', 'hl-mine', t.question);
    const author = t.author || '伙伴';
    if (t.question) bindSource(question, { ...source, kind: 'mine', author: '我' });
    const entry = stack();
    if (t.refs?.length) {
      const details = el('details', 'hl-used', el('summary', '', t.refs.length + ' 段引用'));
      for (const ref of t.refs)
        details.append(
          small(sourceLabel(ref)),
          el('blockquote', 'hl-quote', excerpt(ref)),
          ref.thought ? small('附带想法 · ' + ref.thought) : '',
        );
      entry.append(details);
    }
    entry.append(small('我 · 第 ' + (index + 1) + ' 轮'), question);
    for (const speech of t.speeches?.length
      ? t.speeches
      : [{ text: t.reply, name: author, state: t.state }]) {
      const answer = el('div', 'discussion-reply');
      answer.innerHTML = renderDiscussionReply(speech.text || '', { cjkEmphasis: true });
      for (const a of answer.querySelectorAll('a')) a.replaceWith(...a.childNodes);
      if (
        speech.text &&
        !['pending', 'streaming'].includes(t.state) &&
        !['pending', 'streaming'].includes(speech.state)
      )
        bindSource(answer, { ...source, kind: 'reply', author: speech.name, version: speech.id });
      entry.append(el('strong', '', speech.name), answer);
    }
    if (t.state !== 'complete')
      entry.append(
        small(
          { streaming: '正在回复', cancelled: '已停止', failed: '生成失败', interrupted: '上次中断' }[
            t.state
          ] || '未完成',
        ),
      );
    if (t.state === 'failed' || (t.state === 'complete' && t.reply))
      rated.push({ section: entry, turn: t, label: author, round: index + 1, failed: t.state === 'failed' });
    messages.append(entry);
  }
  if (!thread.legacy && ui.api.quality && document.getElementById('quality-controls')) {
    const quality = createQualityPanel(ui.panel, messages, ui.api.quality, 'hl-');
    ui.quality = quality;
    body.append(quality.toggle, quality.overview, quality.status);
    quality.update({ highlight: thread.id }, rated);
  }
  body.append(messages);
}

function citation(chat, ref, index) {
  const { active: d, ui } = chat;
  const mark = ui.mark(ref.markId);
  const remove = button(
    '×',
    () => {
      d.refs.splice(index, 1);
      chat.changed();
      chat.render();
    },
    'hl-icon',
    '从本次引用移除',
  );
  if (!mark || mark.unavailable || mark.thoughtOnly) return row(small('来源不可用，请移除后发送'), remove);
  const text = excerpt({ parts: ref.parts || mark.parts });
  const note = stack(
    small(
      index +
        1 +
        ' · ' +
        sourceLabel(
          ref.pinnedLocator ? { ...mark, locator: ref.pinnedLocator, commit: ref.pinnedCommit } : mark,
          true,
        ),
    ),
    el('span', 'hl-clamp', text),
    ref.withThought && small('附带想法 · ' + (ref.pinnedThought || mark.thought || '')),
  );
  const adjust = () => {
    ui.manage.trim(
      ref.parts || mark.parts,
      mark.parts,
      (parts) => {
        ref.parts = parts;
        chat.changed();
        chat.render();
      },
      () => chat.render(),
      true,
    );
  };
  const details = () => {
    const preview = stack(small(sourceLabel(mark)), el('p', 'hl-quote', text));
    const thought = ref.pinnedThought || mark.thought;
    if (thought)
      preview.append(
        check('附带想法 · ' + thought, !!ref.withThought, (on) => {
          ref.withThought = on;
          chat.changed();
        }),
      );
    const move = button('上移', () => {
      d.refs.splice(index, 1);
      d.refs.splice(index - 1, 0, ref);
      chat.changed();
      chat.render();
    });
    move.disabled = index === 0;
    ui.present(
      '本次引用',
      preview,
      row(
        move,
        button('调整', adjust),
        button('完成', () => chat.render(), 'hl-primary'),
      ),
      () => chat.render(),
    );
  };
  const item = row(button(note, details, 'hl-ref-body'), button('调整', adjust, 'hl-minor'), remove);
  item.classList.add('hl-ref');
  item.style.setProperty('--hl-color', ui.color(mark.color));
  return item;
}

export function renderComposer(chat) {
  const { ui, active: d, thread } = chat;
  if (!d) {
    ui.close();
    return;
  }
  const busy = chat.pending.has(d.id);
  const back = () => chat.render();
  const route = button(
    (thread ? '' : '归属　') + chat.title + (!thread && d.route !== 'fork' ? '　⌄' : ''),
    () => chat.route(),
    'hl-main',
  );
  route.disabled = !!thread || d.route === 'fork';
  const slots = chat.slots.filter((s) => s.threadId === d.threadId).length;
  chat.slotsNode = button('草稿 ' + slots, () => chat.history(back), 'hl-minor');
  const head = stack(
    route,
    row(
      chat.slotsNode,
      !thread && d.route !== 'fork' && button('加入已有讨论', () => chat.choose([], back, d), 'hl-minor'),
      (thread || d.route !== 'fork') && button('不带前文另问', () => chat.fork(), 'hl-minor'),
      chat.returnTo &&
        button(
          '返回原问题',
          () => {
            const prev = chat.returnTo;
            chat.returnTo = null;
            chat.open(prev);
          },
          'hl-minor',
        ),
    ),
  );
  const body = stack();
  const status = small(busy ? '正在回复…' : chat.offline.has(d.id) ? '待接力' : d.revision ? '已存草稿' : '');
  chat.statusNode = status;
  const refs = stack(...d.refs.map((r, i) => citation(chat, r, i)));
  const isPrivate =
    thread?.private || chat.marks(d.refs).some((m) => m.kind !== 'book') || d.refs.some((r) => r.withThought);
  const summary = row(
    button(
      '本次引用 · ' + d.refs.length + ' 段',
      () => {
        refs.hidden = !refs.hidden;
      },
      'hl-minor',
    ),
    isPrivate && button('私人', () => chat.privacy(), 'hl-private'),
    status,
    button(
      '＋再选划线',
      () => ui.catalog.open(undefined, undefined, { selected: d.refs.map((r) => r.markId), draft: d, back }),
      'hl-minor',
    ),
  );
  if (thread?.isolated || d.route === 'fork') body.append(small('不带原场前文 · 追问沿用新场内容'));
  if (thread?.turns.length) history(chat, body);
  const picker = select(
    '查阅范围',
    Object.entries(scopes).filter(([key]) => key !== 'normal' || (!thread?.isolated && d.route !== 'fork')),
    d.scope,
    (scope) => {
      d.scope = scope;
      chat.changed();
    },
  );
  const partners = ui.profiles.map((p) => [p.id, p.name]);
  const partner = select('讨论伙伴', [['', '默认伙伴'], ...partners], d.partnerId || '', (id) => {
    d.partnerId = id || undefined;
    chat.changed();
  });
  const input = field('textarea', '写下你的问题', d.question);
  input.rows = 2;
  input.maxLength = 12000;
  input.readOnly = busy;
  const send = busy
    ? button('停止', () => ui.change({ type: 'cancel', id: d.id }), 'hl-danger')
    : button('↑', () => chat.send(), 'hl-send', '发送问题');
  const disabled = () =>
    !d.question.trim() ||
    d.refs.some((r) => {
      const m = ui.mark(r.markId);
      return !m || m.unavailable || m.thoughtOnly;
    });
  if (!busy) send.disabled = disabled();
  input.oninput = () => {
    d.question = input.value;
    send.disabled = disabled();
    chat.changed();
  };
  input.onkeydown = (event) => {
    if (!event.isComposing && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (!busy) send.click();
    }
  };
  const controls = row(picker, partner, send);
  const atTop = !thread?.turns.length;
  if (atTop) body.append(summary, refs);
  const footer = atTop ? stack(input, controls) : stack(summary, refs, input, controls);
  refs.classList.add('hl-refs');
  if (busy) {
    head.inert = true;
    summary.inert = true;
    refs.inert = true;
    picker.disabled = partner.disabled = true;
  }
  ui.present(head, body, footer, null, 'compose');
  if (!atTop) ui.panel.querySelector('.hl-scroll').scrollTop = body.scrollHeight;
}
