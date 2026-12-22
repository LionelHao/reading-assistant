import { highlightUI, highlightEntry } from '../highlights/workspace.js';
import { button, element } from '../reflection-fields.js';

const labels = { idea: '构思中', draft: '初稿', editing: '修改中', final: '已定稿', published: '已发布' };

export function phaseBadge(phase) {
  return element('span', 'writing-phase writing-phase-' + phase, labels[phase]);
}

function dateLabel(iso) {
  const date = new Date(iso);
  const today = new Date().toDateString() === date.toDateString();
  return date.toLocaleString(
    'zh-CN',
    today ? { hour: '2-digit', minute: '2-digit' } : { year: 'numeric', month: 'short', day: 'numeric' },
  );
}

function card(title, detail, icon, action) {
  const item = button('', action, 'writing-card');
  const copy = element('span');
  copy.append(element('strong', '', title), element('small', '', detail));
  item.append(element('span', 'ui-icon-' + icon), copy, element('span', 'ui-icon-next-page'));
  return item;
}

export function createWritingHome({ initial, open, dialogs, writing, report }) {
  const home = document.getElementById('writing-home');
  const jump = document.getElementById('jump-writing');
  const start = document.getElementById('start-writing');
  const scroller = document.getElementById('home-scroll');
  const tabs = ['全部作品', '个人创作', '系列项目', '灵感'];
  let catalog = initial;
  let active = 0;
  let project;
  let trigger;
  let scroll = 0;
  let serial = 0;

  function setCatalog(next) {
    if (!next) throw new Error('创作工作区已停用。');
    serial++;
    catalog = next;
    project = catalog.projects.find((p) => p.id === project?.id);
    render();
  }

  async function refresh() {
    const request = ++serial;
    try {
      const next = await writing.list();
      if (request === serial) setCatalog(next);
    } catch (error) {
      if (request === serial) report('创作列表更新失败。' + error.message, true);
    }
  }

  function select(tab, group) {
    active = tab;
    project = group;
    render();
    home.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
  }

  function add(label, initialText = '') {
    const group = label === '项目';
    const input = element(group ? 'input' : 'textarea');
    if (!group) input.rows = 5;
    input.setAttribute('aria-label', label);
    input.placeholder = group ? '系列项目名称' : '留下一句话、一个场景……';
    input.maxLength = group ? 80 : 8000;
    input.value = initialText;
    dialogs.show(group ? '新建系列项目' : '记录灵感', [input], group ? '新建项目' : '记下来', async () => {
      const text = input.value.trim();
      if (!text) throw new Error('请先填写' + label + '。');
      setCatalog(await (group ? writing.project(text) : writing.idea(text)));
      select(group ? 2 : 3);
    });
    input.focus();
  }

  function item(work) {
    const entry = button('', () => open({ id: work.id }), 'writing-item');
    entry.dataset.writingId = work.id;
    const copy = element('span');
    const title = work.title || '未命名作品';
    copy.append(element('strong', '', title), element('small', '', work.excerpt || '和伙伴继续讨论'));
    const category = catalog.projects.find((p) => p.id === work.projectId)?.name || '个人创作';
    entry.title = title;
    entry.append(
      element('span', 'ui-icon-start-writing'),
      copy,
      element('small', '', category),
      phaseBadge(work.phase),
      element('small', '', dateLabel(work.updatedAt)),
      element('span', 'ui-icon-next-page'),
    );
    return entry;
  }

  function render() {
    const { works, projects, ideas } = catalog;
    const personal = works.filter((work) => !work.projectId);
    const counts = [works.length, personal.length, projects.length, ideas.length];
    const heading = element('div', 'writing-line');
    const title = element('h2', '', '我的创作');
    title.tabIndex = -1;
    title.append(element('small', '', works.length + ' 篇作品'));
    heading.append(title);
    if (highlightUI()) heading.append(highlightEntry('work'));
    if (active === 3) heading.append(button('＋ 记录灵感', () => add('灵感'), 'primary'));
    else if (active === 2 && !project) heading.append(button('＋ 新建项目', () => add('项目'), 'primary'));
    else
      heading.append(
        button(
          project ? '＋ 新建项目文章' : '＋ 新建作品',
          () => open({ projectId: project?.id }),
          'primary',
        ),
      );
    const tools = element('div', 'writing-line');
    const buttons = element('div', 'shelf-filters');
    buttons.setAttribute('aria-label', '创作分类');
    buttons.setAttribute('role', 'group');
    tabs.forEach((label, i) => {
      const tab = button(label + '  ' + counts[i], () => select(i));
      tab.dataset.writingTab = String(i);
      tab.setAttribute('aria-pressed', String(active === i));
      buttons.append(tab);
    });
    tools.append(buttons);
    if (active < 2 || project) tools.append(element('small', '', '按最近修改排列'));
    const list = element('div', 'writing-list');
    home.replaceChildren(heading, tools);
    let hint;
    if (active === 3) {
      list.className = 'writing-grid';
      for (const idea of ideas) {
        list.append(card(idea.text, '从这条灵感开始', 'thought-review', () => open({ text: idea.text })));
      }
      hint = '还没有灵感记录。随手记一句话，以后再展开。';
    } else if (active === 2 && !project) {
      list.className = 'writing-grid';
      for (const group of projects) {
        const items = works.filter((work) => work.projectId === group.id);
        const latest = items.length ? ' · 最近修改　' + items[0].title : '';
        list.append(card(group.name, items.length + ' 篇作品' + latest, 'folder', () => select(2, group)));
      }
      hint = '还没有系列项目。可以先为一组文章取个名字。';
    } else {
      if (project) {
        const breadcrumb = element('div', 'writing-row');
        breadcrumb.append(
          button('全部项目', () => select(2), 'ui-icon-back-to-library'),
          element('strong', '', project.name),
        );
        home.append(breadcrumb);
      }
      const results = project
        ? works.filter((w) => w.projectId === project.id)
        : active === 1
          ? personal
          : works;
      list.append(...results.map(item));
      hint = project ? '这个项目里还没有文章。' : '还没有作品。写下一句话，或先和伙伴聊聊。';
    }
    if (!list.childElementCount) home.append(element('div', 'shelf-empty', hint));
    else home.append(list);
  }

  jump.onclick = () => {
    home.scrollIntoView({ block: 'start' });
    home.querySelector('h2').focus({ preventScroll: true });
  };
  start.onclick = () => open({});
  render();
  jump.hidden = start.hidden = home.hidden = false;
  return {
    setCatalog,
    catalog: () => catalog,
    remember() {
      scroll = scroller.scrollTop;
      trigger = document.activeElement;
    },
    async restore() {
      await refresh();
      if (!document.getElementById('writing-view').hidden) return;
      scroller.scrollTop = scroll;
      const previous = trigger?.dataset?.writingId;
      const target =
        previous &&
        [...home.querySelectorAll('[data-writing-id]')].find((el) => el.dataset.writingId === previous);
      (target || (trigger?.isConnected ? trigger : jump)).focus({ preventScroll: true });
    },
  };
}
