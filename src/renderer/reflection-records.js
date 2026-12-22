import { bindSource } from './highlights/sources.js';
import { highlightUI, highlightEntry } from './highlights/workspace.js';
import { renderDiscussionReply } from './discussion-markdown.js';
import { createResearchPanel } from './research-panel.js';
import {
  actions,
  button,
  choices,
  dated,
  element,
  field,
  note,
  optionList,
  section,
} from './reflection-fields.js';

function sourcesOf(reviews, current) {
  const items = new Map();
  if (current) items.set(current, { id: current, label: '刚才在书旁的讨论' });
  for (const review of reviews) {
    for (const source of review.sources) {
      if (review.invalid.includes(source.session) || items.has(source.session)) continue;
      items.set(source.session, { id: source.session, label: source.title, detail: source.date });
    }
  }
  return items;
}

function reviewName(review) {
  return review.prompt || '无主题回顾';
}

function entry(title, subtitle, action) {
  const item = button('', action, 'reflection-entry');
  item.append(element('strong', '', title), element('small', '', subtitle));
  return item;
}

const states = {
  complete: '已完成',
  cancelled: '已停止',
  failed: '生成失败',
  interrupted: '已中断',
  streaming: '生成中',
};

// Browsing local records never calls discovery. Only the explicit new-review form can do that.
export function recordsUI({ snapshot, page, change, research, compose, session, openLink, openSource }) {
  const dossier = createResearchPanel({ snapshot, page, research, compose, showQuestion, showReview });
  const byId = (id) => snapshot().questions.find((q) => q.id === id);
  const byReview = (id) => snapshot().reviews.find((r) => r.id === id);
  function showReviews() {
    const list = element('div', 'reflection-list');
    const records = [...snapshot().reviews].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const r of records) {
      list.append(
        entry(
          reviewName(r),
          [dated(r.createdAt), states[r.state], r.invalid.length && '部分出处失效']
            .filter(Boolean)
            .join(' · '),
          () => showReview(r),
        ),
      );
    }
    if (!records.length) list.append(note('这里会保留每一次回顾，也包括停下时已有的答复。'));
    page('reviews', '往期回顾', actions(button('发起新回顾', () => compose(), 'primary')), list);
  }

  function showReview(review) {
    const { sources, invalid, id, parentId } = review;
    const metadata = note(
      [
        dated(review.createdAt),
        states[review.state] || review.state,
        '本次回看 ' + new Set(sources.map((s) => s.session)).size + ' 场',
      ].join(' · '),
    );
    const reply = element('article', 'discussion-reply reflection-reply');
    reply.innerHTML = renderDiscussionReply(review.reply || '本次没有可展示的回复。');
    const markable = review.reply && !invalid.length && review.state !== 'streaming';
    if (markable)
      bindSource(reply, {
        kind: 'review',
        sourceId: id,
        title: reviewName(review).slice(0, 512),
        version: review.createdAt,
        author: states[review.state],
      });
    if (markable && highlightUI()) metadata.append(highlightEntry('review', id));
    reply.addEventListener('click', (event) => {
      const link = event.target.closest('a');
      if (link) {
        event.preventDefault();
        openLink(link.href);
      }
    });
    const references = element('ul', 'reflection-references');
    for (const s of sources) {
      const line = element(
        'li',
        '',
        '[' + s.number + '] ' + s.title + ' · ' + s.date + ' · 第 ' + s.round + ' 轮',
      );
      if (invalid.includes(s.session)) line.append(element('strong', 'reflection-invalid', '　出处已失效'));
      else if (s.locator && s.sha) {
        line.append(
          '　',
          button('在 GitHub 核对原话', () => openSource(id, s.number), 'reflection-link'),
        );
      }
      references.append(line);
    }
    const trail = element('div', 'reflection-list');
    const parent = byReview(parentId);
    if (parent)
      trail.append(
        entry(reviewName(parent), '上一场 · ' + dated(parent.createdAt), () => showReview(parent)),
      );
    for (const child of snapshot().reviews.filter((r) => r.parentId === id)) {
      trail.append(entry(reviewName(child), '后来继续 · ' + dated(child.createdAt), () => showReview(child)));
    }
    const follow = button('挑一个方向继续想', () => compose({ parentId: id }), 'primary');
    const save = button('留下长期问题…', () => editQuestion({ review }));
    follow.disabled = review.state !== 'complete' || invalid.length > 0;
    save.disabled = invalid.length > 0 || !review.reply;
    page(
      'reviews',
      reviewName(review),
      metadata,
      ...dossier.reviewCard(id),
      reply,
      references,
      actions(follow, save),
      note(
        invalid.length
          ? '部分出处已失效。保留的回顾仅供你核对，不能直接作为新讨论的依据。'
          : follow.disabled
            ? '本次回顾未完成。如需继续，请重新发起并选择范围。'
            : '继续时请用自己的话写下想追问的方向。伙伴要看旧话，仍需你再次选择。',
      ),
      ...(trail.childElementCount ? [section('前后几次回顾', trail)] : []),
    );
  }

  function showQuestions() {
    const list = element('div', 'reflection-list');
    for (const q of snapshot().questions) {
      const summary = [
        dossier.summary(q.id),
        q.versions.length + ' 版问法',
        q.sessions.length + ' 场讨论',
        q.parents.length === 2 ? '合并而来' : q.parents.length ? '从其他问题分出' : '',
        q.invalid.length && '部分出处失效',
      ];
      list.append(entry(q.title, summary.filter(Boolean).join(' · '), () => showQuestion(q.id)));
    }
    if (!list.childElementCount)
      list.append(
        note('有些问题要读很多本书，才会有一点进展。先记下今天的问法，以后还能改写、分开或合在一起想。'),
      );
    page(
      'questions',
      '长期问题',
      actions(button('新建长期问题', () => editQuestion(), 'primary')),
      ...dossier.overview(),
      list,
    );
  }

  function editQuestion({ review, question, parents = [] } = {}) {
    const title = element('textarea');
    title.maxLength = 400;
    title.rows = 3;
    title.id = 'reflection-question-title';
    title.value = question?.title || '';
    const body = [];
    if (review) {
      const quotation = element('blockquote', 'reflection-context', review.reply);
      body.push(
        quotation,
        note('用自己的话确认要留下的问题。保存问题不代表赞同伙伴的猜想，也不会自动关联原讨论。'),
      );
    }
    if (parents.length) {
      body.push(section('保留原问题及其历史', ...parents.map((parent) => element('p', '', parent.title))));
    }
    const candidates = sourcesOf(review ? [review] : [], review ? undefined : session());
    const selection = choices([...candidates.values()]);
    body.push(field('你想长期研究的是什么？', title));
    if (!question && candidates.size) body.push(section('可选关联 · 仅限你勾选的讨论', selection.list));
    const label = question
      ? '改写问题'
      : parents.length === 2
        ? '合并为新问题'
        : parents.length
          ? '另开一支'
          : '新建长期问题';
    const submit = button(
      question ? '确认改写' : '确认保存',
      () => {
        const wording = title.value.trim().replace(/[\r\n\t]+/gu, ' ');
        if (question)
          return change({ type: 'rename', id: question.id, title: wording }, () => showQuestion(question.id));
        const existing = new Set(snapshot().questions.map((q) => q.id));
        change(
          {
            type: 'create',
            title: wording,
            sessions: selection.values(),
            ...(parents.length && { parents: parents.map((q) => q.id) }),
          },
          () => {
            const saved = snapshot().questions.find((q) => !existing.has(q.id) && q.title === wording);
            if (saved) showQuestion(saved.id);
            else showQuestions();
          },
        );
      },
      'primary',
    );
    const update = () => {
      submit.disabled = !title.value.trim() || title.value.trim() === question?.title;
    };
    title.addEventListener('input', update);
    update();
    const cancel = () => {
      if (review) showReview(review);
      else if (question || parents.length) showQuestion((question || parents[0]).id);
      else showQuestions();
    };
    page('questions', label, ...body, actions(submit, button('取消', cancel)));
    title.focus();
  }

  function showQuestion(id) {
    const question = byId(id);
    if (!question) return showQuestions();
    const { questions, reviews } = snapshot();
    const { title, versions, parents, related, sessions, invalid } = question;
    const others = questions.filter((q) => q.id !== id);
    const versionsList = element('ol', 'reflection-versions');
    for (const version of versions) versionsList.append(element('li', '', version));
    const body = [
      actions(
        button('带着这个问题回顾', () => compose({ questionId: id, topic: title }), 'primary'),
        button('改写', () => editQuestion({ question })),
        button('分出新问题', () => editQuestion({ parents: [question] })),
      ),
      ...dossier.questionCard(id),
      section('历次问法', versionsList),
    ];
    const links = element('div', 'reflection-list');
    for (const [index, q] of parents.map(byId).entries()) {
      const version = question.parentVersions?.[index];
      links.append(
        q
          ? entry(
              q.versions[version - 1] || q.title,
              (parents.length === 2 ? '合并前的问题' : '分叉起点') +
                (version ? ' · 第 ' + version + ' 版' : ''),
              () => showQuestion(q.id),
            )
          : note('原问题已移除'),
      );
    }
    for (const q of others.filter((o) => o.parents.includes(id)))
      links.append(
        entry(q.title, q.parents.length === 2 ? '合并后的问题' : '分支', () => showQuestion(q.id)),
      );
    if (links.childElementCount) body.push(section('来路与分支', links));
    const relations = element('div', 'reflection-list');
    for (const q of related.map(byId).filter(Boolean)) {
      relations.append(
        actions(
          button(q.title, () => showQuestion(q.id), 'reflection-link'),
          button('解除关联', () =>
            change({ type: 'relate', id, other: q.id, linked: false }, () => showQuestion(id)),
          ),
        ),
      );
    }
    if (others.length) {
      const other = optionList('选择另一个问题', others);
      const merge = button('合并…', () => editQuestion({ parents: [question, other.selected()] }));
      const connect = button('建立关联', () =>
        change({ type: 'relate', id, other: other.selected().id, linked: true }, () => showQuestion(id)),
      );
      const update = () => {
        merge.disabled = !other.selected();
        connect.disabled = !other.selected() || related.includes(other.selected()?.id);
      };
      other.input.addEventListener('change', update);
      update();
      relations.append(actions(other.input, connect, merge));
      body.push(section('问题之间的联系', relations));
    }
    const available = sourcesOf(reviews, session());
    for (const [index, s] of sessions.entries()) {
      const source = available.get(s) || { id: s, label: '已关联的讨论 · 第 ' + (index + 1) + ' 场' };
      if (invalid.includes(s)) source.detail = '出处已失效，仅供核对';
      available.set(s, source);
    }
    if (available.size) {
      const selection = choices([...available.values()], sessions);
      const save = button('更新关联', () =>
        change({ type: 'sources', id, sessions: selection.values() }, () => showQuestion(id)),
      );
      save.disabled = true;
      selection.list.addEventListener('change', () => {
        const picked = selection.values();
        save.disabled =
          picked.some((s) => invalid.includes(s)) ||
          (picked.length === sessions.length && picked.every((s) => sessions.includes(s)));
      });
      const associations = element('details', 'reflection-associations');
      associations.open = invalid.length > 0;
      associations.append(
        element('summary', '', '关联的讨论 · ' + sessions.length + ' 场'),
        note(
          invalid.length
            ? '请先取消勾选失效的出处，再更新关联。'
            : '取消勾选再更新，可纠正错误归类。更改关联不会改动原话或授权回看。',
        ),
        selection.list,
        actions(save),
      );
      body.push(associations);
    }
    page('questions', title, ...body);
  }
  return {
    showReviews,
    showReview,
    showQuestions,
    researchOverview: dossier.overview,
    showResearch: dossier.show,
  };
}
