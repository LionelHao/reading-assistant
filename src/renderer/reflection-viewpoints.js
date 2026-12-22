import { bindSource } from './highlights/sources.js';
import { highlightUI, highlightEntry } from './highlights/workspace.js';
import { actions, button, dated, element, note } from './reflection-fields.js';

const states = {
  queued: '等待同步',
  working: '同步中',
  failed: '等待重试同步',
  review: '等待 GitHub 合入',
  published: '已同步',
};

function card(entry, source, openSource, openLink, write) {
  const item = element('details', 'viewpoint-card');
  item.dataset.viewpoint = entry.id;
  const summary = element('summary');
  const origin = [
    source?.title || entry.documentTitle || '原资料',
    entry.anchor?.page && '第 ' + entry.anchor.page + ' 页',
    entry.created && dated(entry.created),
    states[entry.status],
  ].filter(Boolean);
  summary.append(element('strong', '', entry.title), element('small', '', origin.join(' · ')));
  const back = button('回到原文', () =>
    openSource({
      ...entry.anchor,
      kind: 'library',
      document: entry.document,
      discussionId: entry.sessionId,
    }),
  );
  const links = actions(back);
  if (write) links.append(button('围绕观点写作', () => write(entry.id)));
  if (!source) {
    back.disabled = true;
    back.title = '原资料目前不在书架中';
    links.append(note(back.title));
  }
  if (entry.url) links.append(button('查看 GitHub 观点', () => openLink(entry.url), 'reflection-link'));
  const text = element('p', 'viewpoint-text', entry.markdown);
  bindSource(text, { kind: 'viewpoint', sourceId: entry.id, title: entry.title });
  if (highlightUI()) links.append(highlightEntry('viewpoint', entry.id));
  item.append(summary, text, links);
  return item;
}

export function showViewpoints({ page, dialog, getBooks, read, openSource, openLink, write, ready }) {
  const status = note('正在读取观点…');
  status.id = 'viewpoints-status';
  status.setAttribute('role', 'status');
  const list = element('div', 'reflection-list');
  list.id = 'viewpoints-list';
  page('viewpoints', '阅读观点', status, list);

  // Each visit owns its elements. A reply from an earlier visit cannot update a reopened dialog.
  let latest = 0;
  let archiveState;
  const active = () => dialog.open && list.isConnected;
  async function refresh() {
    const request = ++latest;
    try {
      const entries = await read();
      if (!active() || request !== latest) return;
      const books = new Map((getBooks?.() ?? []).map((book) => [book.id, book]));
      const expanded = new Set([...list.querySelectorAll('details[open]')].map((el) => el.dataset.viewpoint));
      const cards = entries.map((entry) => {
        const item = card(entry, books.get(entry.document), openSource, openLink, write);
        item.open = expanded.has(entry.id);
        return item;
      });
      status.hidden = cards.length > 0;
      status.textContent = '还没有阅读观点。在讨论里选择「保存为观点」，同意提炼后就能在这里查看。';
      list.replaceChildren(...cards);
    } catch (error) {
      if (!active() || request !== latest) return;
      status.hidden = false;
      status.textContent = error.message || '无法读取阅读观点。';
      status.append(button('重新读取', refresh, 'reflection-link'));
    }
  }
  void refresh().then(() => ready?.(active()));
  return (jobs) => {
    if (!active()) return;
    const next = jobs
      .filter((job) => job.kind === 'archive')
      .map((job) => job.id + job.status)
      .join('|');
    if (next === archiveState) return;
    archiveState = next;
    void refresh();
  };
}
