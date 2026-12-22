import {
  actions,
  button,
  check,
  choices,
  element,
  field,
  groupChoices,
  note,
  section,
} from './reflection-fields.js';
import { recordsUI } from './reflection-records.js';
import { showViewpoints } from './reflection-viewpoints.js';
import { renderDiscussionReply } from './discussion-markdown.js';

// Only offer short, standalone questions. Skip Markdown quotations, code, links
// and source references rather than trying to recover a question from them.
function followUpQuestions(reply) {
  const fragment = element('template');
  fragment.innerHTML = renderDiscussionReply(reply);
  const questions = new Set();
  for (const part of fragment.content.querySelectorAll('p, li')) {
    if (part.closest('blockquote') || part.querySelector('a, code, p, ul, ol')) continue;
    const prose = part.textContent.replace(/[“「『‘"][^”」』’"]*(?:[”」』’"]|$)/gu, '…');
    for (const line of prose.split(/(?<=[。！？!?])(?!\s*\[)|\n/u)) {
      const text = line.trim().replace(/^【追问】\s*/u, '');
      if (!/^[\p{L}\p{N}，、, 《》]{5,80}[？?]$/u.test(text)) continue;
      if (/你(?:当时|曾经|曾|以前)?(?:说过|问过|写过|提到|问道|说的是)/u.test(text)) continue;
      questions.add(text);
      if (questions.size === 3) return questions;
    }
  }
  return questions;
}

export function createReflectionPanel(api = window.readingAssistant, { getBooks, openSource, writing } = {}) {
  const service = api.reflection;
  if (!service) return;
  const dashboard = service.dashboard ?? service.snapshot;
  const get = (id) => document.getElementById(id);
  const dialog = get('reflection-dialog');
  const content = get('reflection-content');
  const notice = get('reflection-status');
  const close = get('reflection-close');
  const nav = get('reflection-nav');
  let state;
  let roster;
  let origin;
  let selected = [];
  let busy = false;
  let deciding = false;
  let waitingForModel = false;
  let generation = 0;
  let updateViewpoints;
  let refreshPeople;
  let rosterRevision = 0;
  api.settings?.onCompanionsChanged?.(async () => {
    if (!dialog.open) return;
    const revision = ++rosterRevision;
    try {
      const settings = await api.settings.companions();
      if (dialog.open && revision === rosterRevision) {
        roster = settings;
        refreshPeople?.();
      }
    } catch (error) {
      if (dialog.open && revision === rosterRevision && !busy) report(error);
    }
  });
  const records = recordsUI({
    snapshot: () => state,
    page,
    change,
    research: service.research && ((command, next) => change(command, next, service.research)),
    compose,
    session: () => origin,
    openLink: (url) => void api.library.openLink(url).catch(report),
    openSource: (id, number) => {
      const version = generation;
      void service
        .source(id, number)
        .then((url) => {
          if (version === generation && dialog.open) return api.library.openLink(url);
        })
        .catch(report);
    },
  });

  function report(error) {
    notice.textContent = error.message || '操作未完成，请稍后重试。';
    notice.classList.add('reflection-invalid');
  }

  function controls() {
    for (const key of nav.querySelectorAll('button')) key.disabled = busy || deciding || !state;
    close.disabled = busy;
    content.inert = busy;
    content.setAttribute('aria-busy', String(busy));
  }

  function page(active, title, ...children) {
    updateViewpoints = undefined;
    refreshPeople = undefined;
    for (const key of nav.querySelectorAll('button')) {
      if (key.dataset.view === active) key.setAttribute('aria-current', 'page');
      else key.removeAttribute('aria-current');
    }
    notice.textContent = '';
    notice.classList.remove('reflection-invalid');
    const heading = element('h3', '', title);
    heading.tabIndex = -1;
    content.replaceChildren(heading, ...children);
    content.parentElement.scrollTop = 0;
    heading.focus({ preventScroll: true });
    controls();
  }

  // Mutations, discovery and model calls never overlap. The stop button is outside
  // the inert content, so another click cannot silently submit a draft twice.
  async function task(message, work, done, { stoppable = false, recover } = {}) {
    if (busy || !dialog.open) return;
    const version = generation;
    busy = true;
    waitingForModel = stoppable;
    controls();
    notice.classList.remove('reflection-invalid');
    notice.textContent = message;
    if (stoppable) {
      const stop = button('停止', async () => {
        stop.disabled = true;
        try {
          await service.cancel();
          if (waitingForModel && version === generation) notice.textContent = '正在停止…';
        } catch (error) {
          if (waitingForModel && version === generation) report(error);
        }
      });
      stop.id = 'reflection-stop';
      notice.append(stop);
      stop.focus();
    }
    try {
      const result = await work();
      if (version !== generation || !dialog.open) return;
      busy = waitingForModel = false;
      notice.textContent = '';
      controls();
      done(result);
    } catch (error) {
      if (version !== generation || !dialog.open) return;
      busy = waitingForModel = false;
      controls();
      recover?.();
      report(error);
    }
  }

  function change(command, next, mutate = service.change) {
    return task(
      '正在保存…',
      () => mutate(command),
      (result) => {
        state = result;
        next();
      },
    );
  }

  function compose({
    questionId,
    parentId,
    topic = '',
    from,
    to,
    ids = selected,
    mode,
    research,
    reminder,
    answerTo,
  } = {}) {
    const question = state.questions.find((q) => q.id === questionId);
    const previous = state.reviews.find((r) => r.id === parentId);
    if (parentId && (previous?.state !== 'complete' || previous.invalid.length)) {
      records.showReviews();
      notice.textContent = '原回顾已失效，无法接续。';
      return;
    }
    const form = element('form');
    form.id = 'reflection-form';
    const text = element('textarea');
    text.id = 'reflection-topic';
    text.rows = 2;
    text.maxLength = 800;
    text.value = topic;
    text.required = Boolean(parentId || research);
    text.placeholder = parentId ? '用自己的话写下这次想追问的一点' : '例如，这几年我怎么看待别人的评价？';
    if (research) {
      form.append(note('只发送本次输入和稍后勾选的原话。不会带入以往的研究结论。'));
      if (reminder)
        form.append(
          note('上次留下的问题，仅供你查看'),
          element('blockquote', 'reflection-context', reminder),
        );
      text.placeholder = '用自己的话写下这次的问题或回答';
    } else if (question) form.append(note('可调整这次发给伙伴的问法，不会改动保存的问题。'));
    if (previous) {
      const questions = followUpQuestions(previous.reply);
      if (questions.size) {
        const list = element('div', 'reflection-list');
        list.id = 'reflection-directions';
        for (const direction of questions) {
          list.append(
            button(
              direction,
              () => {
                text.value = direction;
                update();
                text.focus();
              },
              'reflection-entry',
            ),
          );
        }
        form.append(section('从伙伴的问题里选一句，或自己写', list));
      }
      form.append(note('只使用输入框里的问法。你可以先改写，之前的答复不会自动带入。'));
    }
    if (origin && !question && !parentId)
      form.append(note('从书旁发起，单独保存。刚才的选段和讨论不会自动带入。'));
    form.append(
      field(parentId ? '这次想深入谈什么？' : question ? '这次的问法' : '想从哪个问题出发？（可选）', text),
    );
    if (!question && !parentId) form.append(note('也可以留空，请伙伴找找那些反复出现、还没说清的问题。'));
    const dates = element('div', 'reflection-dates');
    const start = element('input');
    const end = element('input');
    start.type = end.type = 'date';
    start.id = 'reflection-from';
    end.id = 'reflection-to';
    start.value = from || '';
    end.value = to || '';
    dates.append(field('起始日期', start), field('结束日期', end));
    form.append(dates, note('日期留空时不限时段。只查找已获准、可检索的讨论。'));
    function partners(checked) {
      const people = choices(
        roster.profiles.map((p) => ({ id: p.id, label: p.name, detail: p.description })),
        checked,
      );
      people.list.id = 'reflection-partners';
      return people;
    }
    let people = partners(ids);
    const exchange = check('各自回答后，再互相回应一次', mode === 'exchange' && ids.length === 2);
    exchange.input.id = 'reflection-exchange';
    const budget = note('');
    const begin = element('button', 'primary', '查找可回看的讨论');
    const keep =
      answerTo &&
      research &&
      button('只把回答留在本机', () => {
        const answer = text.value.trim();
        if (!answer || busy || deciding || !form.isConnected) return;
        void change(
          { type: 'answer', questionId, revision: research.revision, reviewId: answerTo, text: answer },
          () => records.showResearch(questionId, answerTo),
          service.research,
        );
      });
    begin.type = 'submit';
    begin.id = 'reflection-start';
    function update() {
      if (keep) keep.disabled = !text.value.trim();
      const count = people.values().length;
      exchange.row.hidden = count !== 2;
      if (count !== 2) exchange.input.checked = false;
      const badDates = start.value && end.value && start.value > end.value;
      begin.disabled = Boolean(!count || count > 6 || badDates || (text.required && !text.value.trim()));
      budget.textContent = badDates
        ? '结束日期不能早于起始日期。'
        : !count
          ? '请至少选择一位伙伴。'
          : count > 6
            ? '一次最多选择六位伙伴。'
            : exchange.input.checked
              ? '两位伙伴交叉讨论，最多 4 条发言。'
              : count === 1
                ? '一位伙伴，回答 1 次。'
                : '各自独立回答，最多 ' + count + ' 条发言。';
    }
    form.addEventListener('input', update);
    form.addEventListener('change', update);
    update();
    form.append(
      section('邀请谁一起回顾？', people.list, exchange.row, budget),
      ...(research
        ? [note('思想发现 Agent 还会额外调用模型最多 3 次，逐次查证。新的研究记录只存本机。')]
        : []),
      actions(
        begin,
        ...(keep ? [keep] : []),
        ...(research ? [button('返回研究档案', () => records.showResearch(questionId))] : []),
        note('先在本机查找，选好后才会让伙伴阅读。'),
      ),
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      update();
      if (begin.disabled || !form.isConnected || busy || deciding) return;
      selected = people.values();
      void startReview({
        topic: text.value.trim(),
        ids: selected,
        mode: exchange.input.checked ? 'exchange' : 'independent',
        ...(start.value && { from: start.value }),
        ...(end.value && { to: end.value }),
        ...(questionId && { questionId }),
        ...(research && { research }),
        ...(parentId && { parentId }),
      });
    });
    page(
      'new',
      research
        ? '继续长期研究'
        : parentId
          ? '接着想一想'
          : question
            ? '带着长期问题回顾'
            : '回看一段时间里的讨论',
      form,
      ...(!question && !parentId ? records.researchOverview() : []),
    );
    // Refresh only the list so a draft, its date range and the exchange choice survive.
    refreshPeople = () => {
      const next = partners(people.values());
      people.list.replaceWith(next.list);
      people = next;
      update();
    };
  }

  function offer(input, data) {
    deciding = true;
    const groups = groupChoices(data.groups);
    groups.list.id = 'reflection-offer';
    const permission =
      input.research &&
      check(
        '允许思想发现 Agent 一起阅读我选中的原话',
        false,
        '除伙伴发言外，还会依次调用模型最多 3 次，提出猜想并检查反例。有发现时自动在本机保存一版研究，由你判断是否认同。',
      );
    if (permission) permission.input.id = 'research-permission';
    const approve = button(
      '同意本轮回看',
      () => {
        const selected = groups.values();
        if (
          !deciding ||
          busy ||
          !selected.length ||
          selected.length > 3 ||
          (permission && !permission.input.checked)
        )
          return;
        deciding = false;
        void startReview(input, { token: data.token, approved: true, selected });
      },
      'primary',
    );
    approve.id = 'reflection-approve';
    approve.disabled = true;
    function updateApproval() {
      const count = groups.values().length;
      approve.disabled = count < 1 || count > 3 || Boolean(permission && !permission.input.checked);
      approve.textContent = count
        ? '同意回看所选 ' + count + ' 场' + (permission ? '并研究' : '')
        : '同意本轮回看';
    }
    groups.list.addEventListener('change', updateApproval);
    permission?.input.addEventListener('change', updateApproval);
    const back = button('取消并返回', () => void decline(input));
    back.id = 'reflection-cancel';
    page(
      'new',
      '想让伙伴读哪些旧话？',
      element(
        'p',
        'reflection-scope',
        (input.from || input.to ? (input.from || '最早') + ' 至 ' + (input.to || '最近') : '全部可用时段') +
          '　·　' +
          (input.topic || '开放式思想回顾'),
      ),
      note(
        '本轮参与者 · ' +
          data.partners.join('、') +
          '　' +
          (input.mode === 'exchange' ? '阅读伙伴交叉讨论' : '阅读伙伴各自回答'),
      ),
      groups.list,
      ...(permission ? [permission.row] : []),
      note(
        '每次最多选择三场。确认后，只有勾选的轮次会交给本轮模型。回顾保存在本机，关联和同步由你另行选择。',
      ),
      actions(approve, back),
    );
  }

  function decline(input) {
    return task(
      '正在取消…',
      () => service.cancel(),
      () => {
        deciding = false;
        if (input) compose(input);
        else dialog.close();
      },
    );
  }

  function startReview(input, recall) {
    const message = recall ? '正在阅读你选中的记录…' : '正在本机查找相关讨论…';
    return task(
      message,
      async () => {
        try {
          return await service.start(recall ? { ...input, recall } : input);
        } catch (error) {
          // A failed speech may already have a partial, locally saved review.
          if (recall) state = await dashboard();
          throw error;
        }
      },
      (result) => {
        if (result.recallOffer) return offer(input, result.recallOffer);
        if (result.review) {
          if (input.research) {
            return task(
              '正在读取研究档案…',
              () => dashboard(),
              (updated) => {
                state = updated;
                const saved = state.reviews.find((r) => r.id === result.review.id);
                if (!saved) return records.showReviews();
                records.showReview(saved);
                if (result.researchNote) notice.textContent = result.researchNote;
              },
              { recover: records.showReviews },
            );
          }
          state = {
            ...state,
            reviews: [result.review, ...state.reviews.filter((r) => r.id !== result.review.id)],
          };
          records.showReview(result.review);
          return;
        }
        compose(input);
        notice.textContent = result.note || '这次没有找到适合回看的讨论。';
      },
      { stoppable: true, recover: () => compose(input) },
    );
  }

  function showSync() {
    const questions = check('长期问题和演化历史', state.settings.questions, '包括你保留的问法、分支与关联。');
    const reviews = check('思想回顾正文', state.settings.reviews, '回顾可能包含你和伙伴曾经说过的原话。');
    questions.input.id = 'reflection-sync-questions';
    reviews.input.id = 'reflection-sync-reviews';
    const apply = button('保存设置', () =>
      change({ type: 'settings', questions: questions.input.checked, reviews: reviews.input.checked }, () => {
        showSync();
        notice.textContent = '已保存同步选择，尚未发送。';
      }),
    );
    const preview = button(
      '预览待同步内容',
      () => {
        void task('准备同步预览…', () => service.preview(), showPreview);
      },
      'primary',
    );
    preview.id = 'reflection-preview';
    function update() {
      const dirty =
        questions.input.checked !== state.settings.questions ||
        reviews.input.checked !== state.settings.reviews;
      apply.disabled = !dirty;
      preview.disabled = dirty || (!state.settings.questions && !state.settings.reviews);
    }
    questions.input.addEventListener('change', update);
    reviews.input.addEventListener('change', update);
    update();
    page(
      'sync',
      '同步到个人知识库',
      note('两类记录分别选择，默认仅保存在本机。书架的同步设置不会替你开启这里的选项。'),
      ...(state.research?.length
        ? [note('研究档案和候选线索留在本机。伙伴的回顾正文仍由下面的选项控制。')]
        : []),
      questions.row,
      reviews.row,
      actions(apply, preview),
      note('先保存设置，再逐项查看将发送的文字。关闭某类同步不会删除已经发出的副本。'),
    );
  }

  function showPreview({ files, token }) {
    const list = element('div', 'reflection-list');
    for (const file of files) {
      const fileItem = element('details', 'reflection-preview');
      fileItem.append(element('summary', '', file.path), element('pre', '', file.content));
      list.append(fileItem);
    }
    const publish = button(
      '确认同步到个人知识库',
      () =>
        void task(
          '正在同步…',
          () => service.publish(token),
          (result) => {
            showSync();
            notice.textContent = result.message;
          },
          { recover: showSync },
        ),
      'primary',
    );
    publish.id = 'reflection-publish';
    publish.disabled = !files.length;
    page(
      'sync',
      '核对要发送的内容',
      note('共 ' + files.length + ' 份文件。展开可查看每份文件的完整正文。'),
      list,
      actions(publish, button('返回设置', showSync)),
    );
  }

  function viewpoints(ready) {
    const version = generation;
    updateViewpoints = showViewpoints({
      page,
      dialog,
      getBooks,
      read: () => api.sync.viewpoints(),
      ready,
      write: writing?.fromViewpoint && ((id) =>
        task(
          '正在读取这条观点…',
          () => writing.fromViewpoint(id, () => generation === version && dialog.open),
          () => {
            dialog.close();
            get('writing-question')?.focus();
          },
        )),
      openLink: (url) =>
        task(
          '正在打开观点…',
          () => api.library.openLink(url),
          () => {},
        ),
      openSource: (citation) =>
        task(
          '正在打开原文…',
          () => openSource(citation),
          () => {
            dialog.close();
            get('reading-pane').focus({ preventScroll: true });
          },
        ),
    });
  }

  window.addEventListener('reading-sync-status', ({ detail }) => updateViewpoints?.(detail.jobs));

  const routes = {
    new: () => compose(),
    reviews: records.showReviews,
    viewpoints,
    questions: records.showQuestions,
    sync: showSync,
  };
  nav.addEventListener('click', (event) => {
    const key = event.target.closest('button')?.dataset.view;
    if (key && state && !busy && !deciding) routes[key]();
  });
  function exit() {
    if (busy) return;
    if (deciding) void decline();
    else dialog.close();
  }
  close.addEventListener('click', exit);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    exit();
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    generation++;
    state = origin = roster = undefined;
    updateViewpoints = undefined;
    refreshPeople = undefined;
    busy = deciding = waitingForModel = false;
    selected = [];
    content.replaceChildren();
    notice.textContent = '';
  });
  function open({ session, ids } = {}) {
    if (dialog.open) return;
    generation++;
    origin = session;
    const revision = ++rosterRevision;
    dialog.showModal();
    return task(
      '正在读取本机记录…',
      () => Promise.all([dashboard(), api.settings.companions()]),
      ([data, settings]) => {
        state = data;
        if (!roster || revision === rosterRevision) roster = settings;
        selected = ids?.filter((id) => roster.profiles.some((p) => p.id === id)) || [];
        if (!selected.length) selected = [roster.preferences.defaultId];
        compose();
      },
    );
  }
  document.addEventListener('highlight-reflection', (event) => {
    const mark = event.detail;
    event.finished = (async () => {
      if (!dialog.open) await open();
      if (!state || busy || deciding) return false;
      if (mark.kind === 'viewpoint') return new Promise((resolve) => viewpoints(resolve));
      if (mark.kind === 'review') {
        const review = state.reviews.find((r) => r.id === mark.sourceId && !r.invalid.length);
        if (!review) return false;
        records.showReview(review);
        return true;
      }
      if (mark.kind === 'research' && state.research?.some((r) => r.questionId === mark.sourceId)) {
        records.showResearch(mark.sourceId, mark.version);
        return true;
      }
      return false;
    })();
  });
  const launch = get('open-reflection');
  launch.hidden = false;
  launch.addEventListener('click', () => void open());
  return { open };
}
