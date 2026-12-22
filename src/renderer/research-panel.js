import { bindSource } from './highlights/sources.js';
import { highlightUI, highlightEntry } from './highlights/workspace.js';
import { actions, button, dated, element, field, note, section } from './reflection-fields.js';

const statuses = { waiting: '等待新材料', settled: '已有阶段性认识', paused: '暂时搁置', archived: '已归档' };
const choices = { accept: '暂时认同', reject: '不认同', close: '关闭这个方向' };
const kinds = {
  support: '可能提供佐证',
  challenge: '可能是反例',
  gap: '可能补上缺少的材料',
  distinguish: '或许能分清两种解释',
  boundary: '可能提示不同的适用条件',
  inspire: '可能有另一种解释',
  correction: '可能涉及更正',
};

const active = (project) => project.status === 'waiting' || project.status === 'settled';
const decisionsFor = (project, id) => project.decisions.filter((d) => d.reviewId === id);
const valid = (review) => review?.state === 'complete' && !review.invalid.length;

// All material on these pages stays in the window. Even a follow-up starts
// from a visible, editable question, never a hidden transcript or hypothesis.
export function createResearchPanel({ snapshot, page, research, compose, showQuestion, showReview }) {
  const projectFor = (id) => snapshot().research?.find((project) => project.questionId === id);
  const byQuestion = (id) => snapshot().questions.find((q) => q.id === id);
  const byReview = (id) => snapshot().reviews.find((review) => review.id === id);

  function leads(project) {
    if (!active(project) || byQuestion(project.questionId)?.invalid.length) return [];
    return (snapshot().candidates ?? []).filter((item) => {
      if (item.questionId !== project.questionId) return false;
      if (!item.revisit) return true;
      return valid(byReview(item.revisit)) && decisionsFor(project, item.revisit).at(-1)?.choice === 'reject';
    });
  }

  function overview() {
    const matches = (snapshot().research ?? []).filter((p) => byQuestion(p.questionId) && leads(p).length);
    if (!matches.length) return [];
    const count = matches.reduce((total, project) => total + leads(project).length, 0);
    return [
      actions(
        button(
          '查看 ' + count + ' 条待核对的线索',
          () => {
            const entries = matches.map((project) => {
              const entry = button('', () => show(project.questionId), 'reflection-entry');
              entry.append(
                element('strong', '', byQuestion(project.questionId).title),
                element('small', '', leads(project).length + ' 条本机线索 · 打开研究档案'),
              );
              return entry;
            });
            const list = element('div', 'reflection-list');
            list.append(...entries);
            page(
              'questions',
              '研究新线索',
              note('这里只列出可供对照的记录。继续研究时，请重新选择允许回看的材料。'),
              list,
            );
          },
          'reflection-link',
        ),
        note(matches.length + ' 个长期问题有了新材料'),
      ),
    ];
  }

  function summary(id) {
    const project = projectFor(id);
    if (!project) return '';
    const count = leads(project).length;
    return statuses[project.status] + (count ? ' · ' + count + ' 条待核对' : '');
  }

  function questionCard(id) {
    if (!research) return [];
    const project = projectFor(id);
    const invalid = byQuestion(id).invalid.length;
    if (!project) {
      if (invalid)
        return [
          section('长期研究', note('有讨论出处已失效。可以分出新问题，再选择可用的讨论。普通回顾仍可使用。')),
        ];
      return [
        section(
          '长期研究',
          note('在本机保留每次研究的猜想、反例和没想完的问题。建立档案不会把旧话交给模型。'),
          actions(button('建立研究档案', () => research({ type: 'begin', questionId: id }, () => show(id)))),
        ),
      ];
    }
    return [
      section(
        '长期研究 · ' + summary(id),
        note('已保留 ' + project.editions.length + ' 版研究。档案仅存本机。'),
        actions(button('查看研究档案', () => show(id))),
      ),
    ];
  }

  function reviewCard(id) {
    const project = snapshot().research?.find((p) => p.editions.some((item) => item.reviewId === id));
    if (!project || !byQuestion(project.questionId)) return [];
    return [
      actions(
        button('查看本次研究记录', () => show(project.questionId, id)),
        note('研究档案仅存本机'),
      ),
    ];
  }

  function decisionPage(project, edition, choice) {
    const { questionId, revision } = project;
    const { reviewId } = edition;
    const reason = element('textarea');
    reason.rows = 3;
    reason.maxLength = 800;
    reason.id = 'research-reason';
    const explain = {
      accept: '记录为你的阶段性认识。过去的不同意见仍保留。',
      reject: '会保留你的分歧。只有以后出现新的独立依据，才可能再次建议核对。',
      close: '关闭后不再主动匹配这个方向，也不能再对这一版作决定。你仍可查阅历史。',
    };
    const submit = button(
      '确认' + choices[choice],
      () =>
        research(
          { type: 'decide', questionId, revision, reviewId, choice, reason: reason.value.trim() },
          () => show(questionId, reviewId),
        ),
      'primary',
    );
    page(
      'questions',
      choices[choice],
      note(dated(edition.createdAt) + ' · 思想发现 Agent 的猜想'),
      element('blockquote', 'reflection-context', edition.hypothesis),
      note(explain[choice]),
      field('给以后留一句理由（可选）', reason),
      actions(
        submit,
        button('取消', () => show(questionId, reviewId)),
      ),
    );
  }

  function leadList(project) {
    const items = leads(project);
    if (!items.length) return [];
    const list = element('ul', 'research-leads');
    for (const item of items) {
      const row = element('li');
      if (item.revisit) {
        const rejection = decisionsFor(project, item.revisit).at(-1);
        const old = project.editions.find((e) => e.reviewId === item.revisit);
        if (!old || !rejection) continue;
        row.append(
          element('p', '', dated(rejection.createdAt) + '，你没有认同这个猜想'),
          element('blockquote', 'reflection-context', old.hypothesis),
          ...(rejection.reason ? [note('当时的理由 · ' + rejection.reason)] : []),
        );
      }
      row.append(element('strong', '', item.date.slice(0, 10) + ' · ' + kinds[item.kind]));
      list.append(row);
    }
    return [
      section(
        '待核对的新线索',
        list,
        note('新材料还不能说明你的看法变了。继续研究时，可逐场选择要核对的原话。'),
      ),
    ];
  }

  function editionCard(question, project, edition, index, expanded, resume) {
    const review = byReview(edition.reviewId);
    const decisions = decisionsFor(project, edition.reviewId);
    const last = decisions.at(-1)?.choice;
    const item = element('details', 'research-edition');
    item.open = expanded;
    item.append(
      element(
        'summary',
        '',
        [
          dated(edition.createdAt),
          '第 ' + (index + 1) + ' 版研究',
          last ? choices[last] : '待核对',
          !valid(review) && '出处已失效',
        ]
          .filter(Boolean)
          .join(' · '),
      ),
      note('当时的问法 · ' + question.versions[edition.questionVersion - 1]),
      ...(review && review.prompt !== question.versions[edition.questionVersion - 1]
        ? [note('当次输入 · ' + review.prompt)]
        : []),
    );
    const detail = element('dl', 'research-finding');
    for (const [label, value] of [
      ['这次的进展', edition.progress],
      ['思想发现 Agent 的猜想', edition.hypothesis],
      ['另一种解释', edition.alternative],
      ['反例与质疑', edition.challenge],
      ['还缺什么', edition.gap],
      ['留给你的问题', edition.followUp],
    ]) {
      if (value) detail.append(element('dt', '', label), element('dd', '', value));
    }
    if (valid(review) && !question.invalid.length) {
      bindSource(detail, {
        kind: 'research',
        sourceId: project.questionId,
        version: edition.reviewId,
        title: question.title,
        author: dated(edition.createdAt) + ' · ' + (last ? choices[last] : '待核对'),
      });
      if (highlightUI()) item.append(highlightEntry('research', project.questionId));
    }
    item.append(detail);
    for (const response of edition.responses ?? []) {
      item.append(
        note(dated(response.createdAt) + ' · 我的回答（仅本机）'),
        element('blockquote', 'reflection-context', response.text),
      );
    }
    if (review) {
      const sources = review.sources.filter((s) => edition.citations.includes(s.number));
      const prior = project.editions.slice(0, index).findLast((e) => {
        const decision = decisionsFor(project, e.reviewId).at(-1);
        return (
          decision?.choice === 'reject' &&
          decision.createdAt < edition.createdAt &&
          valid(byReview(e.reviewId)) &&
          e.questionVersion === edition.questionVersion
        );
      });
      if (prior && valid(review)) {
        const decision = decisionsFor(project, prior.reviewId).at(-1);
        const then = byReview(prior.reviewId).sources;
        const later = sources.filter(
          (s) => s.date > decision.createdAt.slice(0, 10) && !then.some((old) => old.session === s.session),
        );
        if (later.length)
          item.append(
            note(dated(decision.createdAt) + ' · 你曾不认同这个问题下的一种解释'),
            element('blockquote', 'reflection-context', prior.hypothesis),
            ...(decision.reason ? [note('当时的理由 · ' + decision.reason)] : []),
            note(
              '这次新增的依据见 ' +
                later.map((s) => '[' + s.number + ']').join('、') +
                '。你仍可以保留原来的看法。',
            ),
          );
      }
      for (const s of sources)
        item.append(note('[' + s.number + '] ' + s.title + ' · ' + s.date + ' · 第 ' + s.round + ' 轮'));
      item.append(button('查看当时的回顾和出处', () => showReview(review), 'reflection-link'));
    }
    for (const d of decisions) {
      item.append(
        element(
          'p',
          'research-decision',
          dated(d.createdAt) + ' · 我选择' + choices[d.choice] + (d.reason ? '\n' + d.reason : ''),
        ),
      );
    }
    if (!valid(review)) item.append(note('原讨论不可用。这一版只保留作历史记录。'));
    else if (active(project) && last !== 'close') {
      const controls = Object.keys(choices)
        .filter((choice) => choice !== last)
        .map((choice) => button(choices[choice] + '…', () => decisionPage(project, edition, choice)));
      if (edition.followUp && !question.invalid.length)
        controls.push(button('写下我的回答', () => resume(edition.followUp, edition.reviewId)));
      item.append(actions(...controls));
    }
    return item;
  }

  function show(id, expanded) {
    const project = projectFor(id);
    const question = byQuestion(id);
    if (!project || !question) return showQuestion(id);
    const { revision, status, editions } = project;
    function resume(reminder, answerTo) {
      compose({
        questionId: id,
        topic: reminder ? '' : question.title,
        research: { revision, questionVersion: question.versions.length },
        reminder,
        answerTo,
      });
    }
    const changeStatus = (status) =>
      research({ type: 'status', questionId: id, revision, status }, () => show(id));
    const controls = [];
    if (!question.invalid.length)
      controls.push(
        active(project)
          ? button('继续研究', () => resume(), 'primary')
          : button('恢复研究', () => changeStatus('waiting'), 'primary'),
      );
    if (active(project)) controls.push(button('暂时搁置', () => changeStatus('paused')));
    if (status !== 'archived') controls.push(button('归档', () => changeStatus('archived')));
    controls.push(button('返回长期问题', () => showQuestion(id), 'reflection-link'));
    const cards = editions
      .map((edition, index) =>
        editionCard(
          question,
          project,
          edition,
          index,
          expanded ? edition.reviewId === expanded : index === editions.length - 1,
          resume,
        ),
      )
      .reverse();
    page(
      'questions',
      question.title,
      element(
        'p',
        'reflection-scope',
        '本机研究 · ' + statuses[status] + ' · ' + dated(project.createdAt) + ' 开始',
      ),
      actions(...controls),
      ...(question.invalid.length
        ? [note('有讨论出处已失效。这份档案留作历史记录。可以返回长期问题，分出新问题并另选可用的讨论。')]
        : active(project)
          ? leadList(project)
          : [note('新线索匹配已暂停。恢复后可以继续研究。')]),
      section(
        '研究历程',
        ...(cards.length ? cards : [note('还没有研究记录。继续研究时，先选择本次想回看的讨论。')]),
      ),
    );
  }
  return { summary, questionCard, reviewCard, overview, show };
}
