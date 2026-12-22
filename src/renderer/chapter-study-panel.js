import { bindSource } from './highlights/sources.js';

const $ = selector => document.querySelector(selector);
const service = window.readingAssistant.chapterStudy;
const panel = $('#chapter-study-panel');
const trigger = $('#open-chapter-study');
const shade = $('#chapter-study-shade');
const select = $('#chapter-study-select');
const generate = $('#chapter-study-generate');
const all = $('#chapter-study-all');
const pause = $('#chapter-study-pause');
const coverage = $('#chapter-study-coverage');
const status = $('#chapter-study-status');
const content = $('#chapter-study-content');
const stateLabel = { queued: '排队中', running: '生成中', paused: '已暂停', failed: '可重试', ready: '已生成' };

export function createChapterStudyPanel({ openSource, onVisibility }) {
  let documentId;
  let currentPage;
  let snapshot;
  let selected;
  let timer;
  let revision = 0;
  let busy = false;
  let error = '';
  let contentKey = '';
  let optionsKey = '';

  function renderEntries(title, chapter, section) {
    const entries = chapter?.[section];
    if (!entries?.length) return;
    const heading = document.createElement('h3');
    heading.textContent = title;
    const list = document.createElement('ul');
    for (const [index, entry] of entries.entries()) {
      const item = document.createElement('li');
      if (entry.title) {
        const label = document.createElement('strong');
        label.textContent = entry.title;
        item.append(label);
      }
      const paragraph = document.createElement('p');
      paragraph.textContent = entry.text;
      // 只记录解读的已完成版本。引文按钮仍然回原页，不把原书正文带入解读。
      if (chapter.state === 'ready' && chapter.key) {
        bindSource(paragraph, {
          kind: 'reply', sourceId: 'chapter:' + documentId, title: chapter.title,
          version: chapter.key, turnId: section + ':' + index, author: '章节解读',
        });
      }
      item.append(paragraph);
      if (entry.aliases?.length) {
        const aliases = document.createElement('p');
        aliases.className = 'discussion-detail';
        aliases.textContent = entry.aliases.join(' · ');
        item.append(aliases);
      }
      const links = document.createElement('div');
      links.className = 'discussion-sources';
      for (const source of entry.sources) {
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'discussion-source';
        link.textContent = `查看原文 · 第 ${source.page} 页`;
        link.title = source.text;
        link.addEventListener('click', () => {
          void openSource(source).catch(failure => { status.textContent = failure.message; });
        });
        links.append(link);
      }
      item.append(links);
      list.append(item);
    }
    content.append(heading, list);
  }

  function render() {
    const chapters = snapshot?.chapters || [];
    if (!chapters.some(chapter => chapter.chapter === selected)) {
      selected = (chapters.find(chapter => currentPage >= chapter.page && currentPage <= chapter.lastPage) ||
        chapters[0])?.chapter;
    }
    const current = chapters.find(chapter => chapter.chapter === selected);
    const options = chapters.map(chapter => [chapter.chapter, chapter.title, chapter.state]);
    const signature = JSON.stringify(options);
    if (signature !== optionsKey) {
      select.replaceChildren(...options.map(([id, title, state]) =>
        new Option(stateLabel[state] ? title + ' · ' + stateLabel[state] : title, id)));
      optionsKey = signature;
    }
    select.value = selected ?? '';
    select.disabled = !chapters.length;
    const working = chapters.some(chapter => ['queued', 'running'].includes(chapter.state));
    generate.disabled = busy || !current || ['running', 'ready'].includes(current.state);
    generate.textContent = ({ queued: '优先生成', paused: '继续此章', failed: '重试此章' })[current?.state] || '生成选定章节';
    all.disabled = busy || !chapters.some(chapter => ['missing', 'paused', 'failed'].includes(chapter.state));
    pause.hidden = !working;
    pause.disabled = busy;
    coverage.textContent = chapters.length ? `整书覆盖 ${snapshot.ready} / ${snapshot.total} 章` : '';
    const message = !chapters.length ? '正在等待 PDF 章节索引。' : current?.state === 'running'
      ? `已处理 ${current.completed} / ${current.batches} 批原文` : stateLabel[current?.state];
    status.textContent = error || current?.error || message || '';
    const key = current?.key + ':' + current?.state;
    if (key === contentKey) return;
    contentKey = key;
    content.replaceChildren();
    renderEntries('章节摘要', current, 'summary');
    renderEntries('知识点', current, 'points');
  }

  async function refresh(requested) {
    const version = revision;
    try {
      const data = await service.view(documentId);
      if (version !== revision) return;
      snapshot = data;
      if (requested) selected = data.chapters.find(chapter => chapter.key === requested)?.chapter;
    } catch (failure) {
      if (version !== revision) return;
      error = failure.message;
    } finally {
      if (version === revision && !panel.hidden) {
        render();
        timer = setTimeout(refresh, 1200);
      }
    }
  }

  async function run(action) {
    const version = revision;
    busy = true;
    error = '';
    render();
    try {
      const data = await action(documentId);
      if (version === revision && data) snapshot = data;
    } catch (failure) {
      if (version === revision) error = failure.message;
    } finally {
      if (version === revision) {
        busy = false;
        render();
      }
    }
  }

  function close(restoreFocus = true) {
    if (panel.hidden) return;
    revision += 1;
    clearTimeout(timer);
    panel.hidden = shade.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    onVisibility(false);
    if (restoreFocus && !trigger.hidden) trigger.focus();
  }

  select.addEventListener('change', () => { selected = Number(select.value); error = ''; render(); });
  generate.addEventListener('click', () => void run(id => service.start(id, selected)));
  all.addEventListener('click', () => void run(id => service.start(id, null)));
  pause.addEventListener('click', () => void run(id => service.cancel(id)));
  shade.addEventListener('click', () => close());
  $('#close-chapter-study').addEventListener('click', () => close());

  return {
    get visible() { return !panel.hidden; },
    close,
    open(id, page, requested) {
      documentId = id;
      currentPage = page;
      snapshot = selected = undefined;
      error = contentKey = optionsKey = '';
      busy = false;
      revision += 1;
      clearTimeout(timer);
      panel.hidden = shade.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      onVisibility(true);
      render();
      $('#close-chapter-study').focus();
      return refresh(requested);
    },
  };
}
