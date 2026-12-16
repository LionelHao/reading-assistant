import { createDiscussionPanel } from './discussion-panel.js';
import { createShelfHome } from './shelf-home.js';
import { createReadingMarks } from './reading-marks.js';
import { createChapterStudyPanel } from './chapter-study-panel.js';

const library = window.readingAssistant.library;
const inbox = window.readingAssistant.inbox;
const $ = selector => document.querySelector(selector);
const shelf = $('#shelf-drawer');
const workspace = $('#reader-view');
const shelfShade = $('#shelf-shade');
const openShelf = $('#open-shelf');
const importDialog = $('#import-dialog');
const bubble = $('#selection-actions');
const highlightSelection = $('#highlight-selection');
const discussionToggle = $('#open-discussion');
const studyToggle = $('#open-chapter-study');
const shelfItems = $('#shelf-items');
const importForm = $('#web-import');
const importUrl = $('#web-url');
const importWeb = $('#import-web');
const chooseFiles = $('#choose-files');
const verifyWeChat = $('#verify-wechat');
const shelfStatus = $('#shelf-status');
const readerStatus = $('#reader-status');
const pane = $('#reading-pane');
const empty = $('#empty-reader');
const reader = $('#document-reader');
const toolbarTitle = $('#current-title');
const toolbarKind = $('#current-kind');
const body = $('#document-body');
const source = $('#document-source');
const citationExcerpt = $('#citation-excerpt');
const chapterControl = $('#chapter-control');
const chapterSelect = $('#chapter-select');
const pdfControls = $('#pdf-controls');
const pageNumber = $('#page-number');
const zoomMenu = $('#pdf-zoom');
const zoomOut = $('#pdf-zoom-out');
const zoomIn = $('#pdf-zoom-in');
const zoomSteps = [...zoomMenu.options].map(option => Number(option.value)).filter(Number.isFinite);
const previous = $('#previous-page');
const next = $('#next-page');

const labels = { web: '网页文章', txt: 'TXT', epub: 'EPUB', pdf: 'PDF' };
let items = [];
let current;
let pdf;
let documentRequest = 0;
let pageRequest = 0;
let savingTimer;
let importing = false;
let selection = '';
let transitioning = false;
let pendingWeChatUrl;
let resizeTimer;
let renderedPercent = 100;
let feedbackTimer;
const home = createShelfHome({
  open: openDocument,
  update: showLibrary,
  report: feedback,
});
// 写作自行装配。关闭功能或载入失败时，原阅读、提炼和同步仍可独立使用。
const writing = {};
const discussion = createDiscussionPanel({
  writing,
  getBooks: () => items,
  openSource: jumpToSource,
  onVisibility(visible) {
    if (visible) {
      study.close(false);
      setDrawer(false);
    }
    $('#discussion-shade').hidden = !visible;
    pane.inert = visible || study.visible || !shelf.hidden;
    bubble.hidden = true;
  },
  onChanged: id => { void refreshMarks(id); },
  sameAnchor: (saved, wanted) => marks.matches(saved, wanted),
});
const study = createChapterStudyPanel({
  openSource: jumpToSource,
  onVisibility(visible) {
    pane.inert = visible || discussion.visible || !shelf.hidden;
    bubble.hidden = true;
  },
});
const marks = createReadingMarks({
  body, pane, layer: $('#discussion-marks'),
  onOpen: (ids, from) => { void discussion.open({ ids, from }); },
  onSelection(position) {
    bubble.hidden = !position || discussion.visible || study.visible || !shelf.hidden || transitioning;
    if (bubble.hidden) return;
    const { line, bounds, anchor } = position;
    if (selection !== anchor.text) {
      selection = anchor.text;
      scheduleSave();
    }
    const width = bubble.offsetWidth;
    const rightSpace = line.right + width + 8 <= innerWidth;
    bubble.style.left = Math.max(8, Math.min(innerWidth - width - 6, rightSpace ? line.right + 6 : line.right - width)) + 'px';
    const top = rightSpace ? line.top + (line.height - 36) / 2 : line.top - 40;
    bubble.style.top = Math.max(bounds.top + 4, Math.min(bounds.bottom - 40, top)) + 'px';
  },
});

function feedback(message, error = false) {
  const toast = $('#app-feedback');
  clearTimeout(feedbackTimer);
  toast.textContent = message;
  toast.hidden = !message;
  toast.classList.toggle('error', error);
  feedbackTimer = setTimeout(() => { toast.hidden = true; }, 3800);
}

function showLibrary(state) {
  items = state.items;
  showShelf();
  home.setState(state);
}

function showInbox(entries) {
  const list = $('#shelf-inbox');
  const rows = entries.map(({ mid, position, host, createdMs, state }) => {
    const row = document.createElement('li');
    const time = new Date(createdMs).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
    const label = document.createElement('span');
    const status = { verification: '需要微信验证', failed: '导入失败', retry: '稍后自动重试' };
    label.textContent = `飞书 · ${time} · 第 ${position + 1} 篇 · ${host} · ${status[state]}`;
    row.append(label);
    if (state === 'retry') return row;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = state === 'verification' ? '打开微信验证' : '重新导入';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await inbox.resume(mid, position);
      } catch (error) {
        feedback(error.message, true);
      } finally {
        button.disabled = false;
        void refreshIncoming();
      }
    });
    row.append(button);
    return row;
  });
  list.replaceChildren(...rows);
  list.hidden = !rows.length;
}

// An import can finish while the initial list or a previous notification is still loading.
let incomingRevision = 0;
async function refreshIncoming() {
  const revision = ++incomingRevision;
  const [shelfResult, pending] = await Promise.allSettled([library.list(), inbox.list()]);
  if (revision !== incomingRevision) return;
  if (shelfResult.status === 'fulfilled') showLibrary(shelfResult.value);
  else feedback(shelfResult.reason.message, true);
  if (pending.status === 'fulfilled') showInbox(pending.value);
  else feedback('暂时无法读取飞书导入任务。', true);
  return shelfResult.value;
}

function setDrawer(visible, restoreFocus = false) {
  if (visible) discussion.close(false);
  shelf.hidden = shelfShade.hidden = !visible;
  openShelf.setAttribute('aria-expanded', String(visible));
  if (visible) study.close(false);
  pane.inert = visible || discussion.visible || study.visible;
  bubble.hidden = true;
  if (visible) $('#close-shelf').focus();
  else if (restoreFocus) openShelf.focus();
}

async function refreshMarks(id) {
  try {
    await marks.refresh(id);
  } catch (error) {
    if (current?.id === id) readerStatus.textContent = error.message;
  }
}

async function returnToShelf() {
  const request = ++documentRequest;
  pageRequest += 1;
  await savePosition();
  if (request !== documentRequest) return;
  transitioning = false;
  study.close(false);
  setDrawer(false);
  discussion.setDocument(undefined);
  marks.setContext(undefined);
  current = undefined;
  workspace.hidden = true;
  const closing = pdf;
  pdf = null;
  home.show(true);
  try {
    await closing?.close();
    const state = await library.list();
    if (request === documentRequest) showLibrary(state);
  } catch (error) {
    feedback(error.message, true);
  }
}

function openImport(mode) {
  for (const tab of document.querySelectorAll('[data-import-kind]')) {
    tab.setAttribute('aria-pressed', String(tab.dataset.importKind === mode));
  }
  importForm.hidden = mode !== 'web';
  chooseFiles.hidden = mode !== 'file';
  if (!importDialog.open) importDialog.showModal();
  if (mode === 'web') importUrl.focus();
  else chooseFiles.focus();
}

/** 书架引文返回阅读位置，用户点击外部来源时交由系统浏览器打开。 */
async function jumpToSource(citation) {
  if (citation.kind === 'project' || citation.kind === 'web') {
    await library.openLink(citation.url);
    return;
  }
  await openDocument(citation.document, { keepDiscussion: discussion.visible });
  if (current?.id !== citation.document) throw new Error('无法打开引用资料。');
  if (citation.page && pdf) {
    if (!await showPdfPage(citation.page, citation.scroll || 0)) return;
  } else if (typeof citation.scroll === 'number') {
    pane.scrollTop = citation.scroll;
  }
  if (marks.reveal(citation)) return;
  if (Number.isSafeInteger(citation.sourceStart)) {
    citationExcerpt.textContent = citation.text;
    citationExcerpt.hidden = false;
    citationExcerpt.scrollIntoView({ block: 'start' });
    return;
  }
  // 网页的重复标题会从阅读正文移除，索引片段仍可能以该标题开头。
  const [firstLine, ...remaining] = citation.text.split(/\r?\n/u);
  const text = current.kind === 'web' && firstLine.trim() === current.title && remaining.length
    ? remaining.join('\n') : citation.text;
  const needle = text.normalize('NFKC').replace(/\s+/g, '').slice(0, 45);
  if (!needle) return;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let prefix = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const combined = prefix + node.nodeValue.normalize('NFKC').replace(/\s+/g, '');
    if (combined.includes(needle)) {
      node.parentElement.scrollIntoView({ block: 'center' });
      break;
    }
    prefix = combined.slice(-needle.length);
  }
}

/** 显示一次导入或保存的结果，保留正文界面用于继续阅读。 */
function report(message, error = false) {
  shelfStatus.textContent = message;
  shelfStatus.classList.toggle('error', error);
}

/** 保留目前加载的资料与页位置，供之后重新打开。 */
function savePosition() {
  clearTimeout(savingTimer);
  if (!current || transitioning) return Promise.resolve();
  return library.saveLocation(current.id, {
    page: current.page, scroll: pane.scrollTop, selection,
    ...(pdf && { pdfZoom: zoomMenu.value, scrollLeft: pane.scrollLeft }),
    progress: pane.scrollHeight > pane.clientHeight ? pane.scrollTop / (pane.scrollHeight - pane.clientHeight) * 100 : 100,
  }).catch(() => {
    readerStatus.textContent = '无法保存阅读位置';
  });
}

/** 避免滚动过程中为每个像素写入一次本地文件。 */
function scheduleSave() {
  clearTimeout(savingTimer);
  savingTimer = setTimeout(savePosition, 90);
}

/** 更新书架列表及当前选中状态。 */
function showShelf() {
  const buttons = items.map(item => {
    const button = document.createElement('button');
    button.className = 'shelf-item';
    button.type = 'button';
    button.dataset.id = item.id;
    if (item.id === current?.id) button.setAttribute('aria-current', 'true');
    const type = document.createElement('span');
    type.className = 'shelf-format';
    type.textContent = item.kind === 'web' ? '网页' : labels[item.kind];
    const title = document.createElement('span');
    title.className = 'shelf-title';
    title.textContent = item.title;
    button.append(type, title);
    return button;
  });
  shelfItems.replaceChildren(...buttons);
}

/** 记录章节的位置并建立可直接跳转的目录。 */
function showChapters(headings) {
  chapterSelect.replaceChildren(new Option('目录', ''), ...headings.map((heading, index) => {
    const anchor = `reading-heading-${index}`;
    heading.dataset.readerAnchor = anchor;
    return new Option((heading.dataset.chapterLabel || heading.textContent.trim()).slice(0, 90), anchor);
  }));
  chapterControl.hidden = headings.length === 0;
}

/** 按章节或原始文本段落呈现 TXT，保留原始空格和换行。 */
function showText(text) {
  const headingPattern = /^(?:第[〇零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾0-9]+\s*[章节卷篇部回][^\r\n]*|Chapter\s+\d+[^\r\n]*)$/gim;
  const headings = [];
  const parts = [];
  let offset = 0;
  /** 将完整原文片段保留在同一个排版块内。 */
  function paragraph(value) {
    if (!value) return;
    const pre = document.createElement('pre');
    pre.className = 'txt-passage';
    pre.textContent = value;
    parts.push(pre);
  }
  for (const match of text.matchAll(headingPattern)) {
    if (headings.length >= 200) break;
    paragraph(text.slice(offset, match.index));
    const heading = document.createElement('h3');
    heading.textContent = match[0];
    parts.push(heading);
    headings.push(heading);
    offset = match.index + match[0].length;
  }
  paragraph(text.slice(offset));
  body.replaceChildren(...parts);
  showChapters(headings);
}

// Keep the exact indexed text, including paragraph separators, for highlights and citations.
async function showEpub({ text, blocks, images }) {
  const fragment = document.createDocumentFragment();
  const headings = [];
  const decoding = [];
  let offset = 0;
  for (const block of blocks) {
    let node;
    if (block.image !== undefined) {
      node = document.createElement('img');
      node.alt = block.alt;
      node.src = images[block.image];
      decoding.push(node.decode().catch(() => { node.hidden = true; }));
    } else {
      node = document.createElement(block.heading ? 'h3' : 'p');
      node.textContent = text.slice(offset, block.end);
      offset = block.end;
    }
    if (block.label) {
      node.dataset.chapterLabel = block.label;
      headings.push(node);
    }
    fragment.append(node);
  }
  body.replaceChildren(fragment);
  showChapters(headings);
  // Restore the last scroll position only once local illustrations have their final height.
  await Promise.all(decoding);
}

/** 更换 PDF 页码并在页面可阅读后持久化位置。 */
async function showPdfPage(value, scroll = 0, left = 0, center) {
  if (!pdf || !current || !Number.isInteger(value)) return false;
  clearTimeout(resizeTimer);
  const id = current.id;
  const request = ++pageRequest;
  const page = Math.max(1, Math.min(value, pdf.pageCount));
  current.pendingPdfPosition = { page, scroll, left, center };
  citationExcerpt.hidden = true;
  marks.setContext(id, page, false);
  pageNumber.value = page;
  previous.disabled = page <= 1;
  next.disabled = page >= pdf.pageCount;
  readerStatus.textContent = `正在打开第 ${page} 页…`;
  try {
    const style = getComputedStyle(reader);
    const available = {
      width: Math.max(1, pane.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)),
      height: Math.max(1, pane.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)),
    };
    const result = await pdf.show(page, zoomMenu.value, available);
    if (request !== pageRequest || current?.id !== id) return false;
    const { percent, recognition } = result;
    renderedPercent = percent;
    zoomOut.disabled = percent <= zoomSteps[0];
    zoomIn.disabled = percent >= zoomSteps.at(-1);
    current.page = page;
    pane.scrollTo(left, scroll);
    if (center) {
      const surface = body.firstElementChild.getBoundingClientRect();
      const bounds = pane.getBoundingClientRect();
      pane.scrollBy(surface.left + center.x * surface.width - bounds.left - pane.clientWidth / 2,
        surface.top + center.y * surface.height - bounds.top - pane.clientHeight / 2);
    }
    marks.setContext(id, page);
    readerStatus.textContent = [`第 ${page} 页，共 ${pdf.pageCount} 页`, Math.round(percent) + '%', recognition].filter(Boolean).join(' · ');
    await savePosition();
    return request === pageRequest && current?.id === id;
  } catch {
    if (request === pageRequest && current?.id === id) {
      marks.setContext(id, current.page);
      readerStatus.textContent = '无法打开该 PDF 页面。';
    }
    return false;
  } finally {
    if (request === pageRequest && current?.id === id) delete current.pendingPdfPosition;
  }
}

/** 加载选中的文档，恢复它的页码和滚动位置。 */
async function openDocument(id, { keepDiscussion = false } = {}) {
  if (!id || !$('#writing-view').hidden) return;
  setDrawer(false);
  if (current?.id === id && !transitioning) return;
  const request = ++documentRequest;
  await savePosition();
  if (request !== documentRequest) return;
  if (!keepDiscussion) discussion.close(false);
  study.close(false);
  marks.setContext(undefined);
  citationExcerpt.hidden = true;
  workspace.hidden = false;
  home.hide();
  $('#app-feedback').hidden = true;
  pageRequest += 1;
  transitioning = true;
  const previousPdf = pdf;
  pdf = null;
  readerStatus.textContent = '正在打开资料…';
  toolbarTitle.textContent = toolbarTitle.title = '';
  toolbarKind.textContent = '';
  reader.hidden = true;
  empty.hidden = false;
  discussionToggle.disabled = true;
  studyToggle.hidden = true;
  chapterControl.hidden = pdfControls.hidden = true;
  try {
    await previousPdf?.close();
    const contents = await library.get(id, (page, total) => {
      if (request === documentRequest) readerStatus.textContent = `正在本机识别扫描文字 · 第 ${page} / ${total} 页`;
    });
    if (request !== documentRequest) return;
    const { item, location } = contents;
    current = { ...item, page: location?.page || 1 };
    selection = location?.selection || '';
    reader.hidden = false;
    empty.hidden = true;
    body.className = `source-${item.kind}`;
    body.replaceChildren();
    chapterControl.hidden = true;
    pdfControls.hidden = true;
    toolbarTitle.textContent = toolbarTitle.title = item.title;
    toolbarKind.textContent = labels[item.kind];
    $('#document-title').textContent = item.title;
    source.replaceChildren();
    showShelf();

    if (item.kind === 'web') {
      try {
        const url = new URL(item.source);
        const link = document.createElement('a');
        link.href = url.href;
        link.textContent = url.hostname;
        source.append(link);
      } catch {
        source.textContent = '网页';
      }
      if (item.byline) source.append(` · ${item.byline}`);
      body.innerHTML = contents.body.html;
      const firstTitle = body.querySelector('h1, h2');
      if (firstTitle?.textContent.trim() === item.title) firstTitle.remove();
      showChapters([...body.querySelectorAll('h1,h2,h3,h4')]);
    } else if (item.kind === 'epub') {
      source.textContent = [item.byline, 'EPUB · 仅本机'].filter(Boolean).join(' · ');
      await showEpub(contents.body);
    } else if (item.kind === 'txt') {
      source.textContent = `${item.filename} · ${item.encoding.toUpperCase()}`;
      showText(contents.body.text);
    } else {
      source.textContent = item.filename;
      const { openPdf } = await import('./pdf-reader.js');
      const candidate = await openPdf(item.id, body, contents.body);
      if (request !== documentRequest) {
        await candidate.close();
        return;
      }
      pdf = candidate;
      pageNumber.max = pdf.pageCount;
      $('#page-total').textContent = `/ ${pdf.pageCount}`;
      zoomMenu.value = location?.pdfZoom || 'page';
      if (!zoomMenu.value) zoomMenu.value = 'page';
      pdfControls.hidden = false;
      await showPdfPage(current.page, location?.scroll || 0, location?.scrollLeft || 0);
    }
    if (request !== documentRequest) return;
    if (!pdf) {
      pane.scrollTop = location?.scroll || 0;
      readerStatus.textContent = '';
    }
    transitioning = false;
    studyToggle.hidden = item.kind !== 'pdf';
    discussion.setDocument(item, keepDiscussion);
    if (!pdf) marks.setContext(id);
    void refreshMarks(id);
    if (!keepDiscussion) (pdf ? pane : $('#document-title')).focus({ preventScroll: true });
    await savePosition();
  } catch (error) {
    if (request !== documentRequest) return;
    transitioning = false;
    current = undefined;
    discussion.setDocument(undefined);
    marks.setContext(undefined);
    toolbarTitle.textContent = toolbarTitle.title = '';
    toolbarKind.textContent = '';
    reader.hidden = true;
    empty.hidden = false;
    readerStatus.textContent = error.message || '无法打开资料。';
    showShelf();
  }
}

/** 执行一次导入，允许多文件中某个文件失败后继续其余文件。 */
async function runImports(entries, importer, progress = '正在导入…') {
  if (importing || entries.length === 0) return;
  importing = true;
  importWeb.disabled = true;
  chooseFiles.disabled = true;
  verifyWeChat.hidden = true;
  pendingWeChatUrl = undefined;
  const errors = [];
  let imported = 0;
  let duplicates = 0;
  try {
    for (const entry of entries) {
      report(progress);
      try {
        const { data, error, code } = await importer(entry, (page, total) => {
          report(`正在本机识别扫描文字 · 第 ${page} / ${total} 页`);
        });
        if (error) {
          errors.push(error);
          if (code === 'WECHAT_VERIFICATION_REQUIRED') pendingWeChatUrl = entry;
          continue;
        }
        if (data.duplicate) duplicates += 1;
        else imported += 1;
      } catch (error) {
        errors.push(error.message);
      }
    }
    if (imported || duplicates) {
      showLibrary(await library.list());
      if (!$('#shelf-home').hidden) home.clearFilters();
    }
    const outcome = [imported && `已导入 ${imported} 份资料`, duplicates && `${duplicates} 份资料已在书架`,
      errors.length && errors.join(' ')].filter(Boolean);
    report(outcome.join('。'), errors.length > 0);
    if (!errors.length && outcome.length) {
      importDialog.close();
      importUrl.value = '';
      feedback(outcome.join('。'));
    } else if (!importDialog.open && outcome.length) feedback(outcome.join('。'), true);
  } catch (error) {
    report(error.message, true);
    if (!importDialog.open) feedback(error.message, true);
  } finally {
    importing = false;
    importWeb.disabled = false;
    chooseFiles.disabled = false;
    verifyWeChat.hidden = !pendingWeChatUrl;
  }
}

/** 微信拒绝普通抓取时，继续用正常的微信页面完成同一次导入。 */
async function importWebArticle(url) {
  const result = await library.addWeb(url);
  if (result.code !== 'WECHAT_VERIFICATION_REQUIRED') return result;
  report('正在通过微信窗口打开原文。如有验证提示，请在微信页面操作。');
  return library.verifyWeChat(url);
}

for (const button of document.querySelectorAll('[data-import]')) {
  button.addEventListener('click', () => openImport('web'));
}
for (const tab of document.querySelectorAll('[data-import-kind]')) {
  tab.addEventListener('click', () => openImport(tab.dataset.importKind));
}
$('#close-import').addEventListener('click', () => importDialog.close());
openShelf.addEventListener('click', () => setDrawer(shelf.hidden, !shelf.hidden));
$('#close-shelf').addEventListener('click', () => setDrawer(false, true));
shelfShade.addEventListener('click', () => setDrawer(false, true));
$('#back-to-shelf').addEventListener('click', () => void returnToShelf());
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
  if (!shelf.hidden) setDrawer(false, true);
  else if (discussion.visible) discussion.close();
  else if (study.visible) study.close();
});
studyToggle.addEventListener('click', () => {
  if (study.visible) return study.close();
  if (current?.kind !== 'pdf' || transitioning) return;
  discussion.close(false);
  setDrawer(false);
  study.open(current.id, current.page);
});
function openDiscussion(from, useSelection) {
  const anchor = useSelection ? marks.navigatorAnchor() : undefined;
  window.getSelection()?.removeAllRanges();
  void discussion.open({ from, anchor });
}
for (const button of [bubble, discussionToggle]) {
  button.addEventListener('pointerdown', event => {
    if (marks.navigatorAnchor()) event.preventDefault();
  });
}
$('#discuss-selection').addEventListener('click', () => openDiscussion(discussionToggle, true));
highlightSelection.addEventListener('click', async () => {
  const anchor = marks.navigatorAnchor();
  if (!current || !anchor || highlightSelection.disabled) return;
  const id = current.id;
  highlightSelection.disabled = true;
  try {
    await window.readingAssistant.discussion.create(id, { ...anchor, highlighted: true });
    if (current?.id === id) {
      window.getSelection()?.removeAllRanges();
      await refreshMarks(id);
      feedback('已标记原文');
    }
  } catch (error) {
    feedback(error.message, true);
  } finally {
    highlightSelection.disabled = false;
  }
});
discussionToggle.addEventListener('click', () => {
  if (discussion.visible) discussion.close();
  else openDiscussion(discussionToggle, true);
});

importForm.addEventListener('submit', event => {
  event.preventDefault();
  void runImports([importUrl.value.trim()], importWebArticle);
});
importUrl.addEventListener('input', () => {
  pendingWeChatUrl = undefined;
  verifyWeChat.hidden = true;
});
verifyWeChat.addEventListener('click', () => {
  if (pendingWeChatUrl) {
    void runImports([pendingWeChatUrl], library.verifyWeChat,
      '请在微信窗口按提示验证。原文打开后会自动导入。');
  }
});
chooseFiles.addEventListener('click', async () => {
  try {
    await runImports(await library.chooseFiles(), library.addFile);
  } catch (error) {
    report(error.message, true);
  }
});
window.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  if (!$('#writing-view').hidden) return;
  document.body.classList.add('dropping');
});
window.addEventListener('dragleave', event => {
  if (!event.relatedTarget) document.body.classList.remove('dropping');
});
window.addEventListener('drop', event => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  document.body.classList.remove('dropping');
  if (!$('#writing-view').hidden) return;
  const paths = [...event.dataTransfer.files].map(library.filePath).filter(Boolean);
  if (!paths.length || importing) return;
  openImport('file');
  void runImports(paths, library.addFile);
});
shelfItems.addEventListener('click', event => {
  const button = event.target.closest('button[data-id]');
  if (button) void openDocument(button.dataset.id);
});
reader.addEventListener('click', event => {
  const link = event.target.closest('a[href]');
  if (!link) return;
  event.preventDefault();
  const href = link.getAttribute('href');
  if (href.startsWith('#')) {
    if (href.length > 1) body.querySelector(`#${CSS.escape(href.slice(1))}`)?.scrollIntoView();
    return;
  }
  void library.openLink(href).catch(error => report(error.message, true));
});
chapterSelect.addEventListener('change', () => {
  if (chapterSelect.value) body.querySelector(`[data-reader-anchor="${chapterSelect.value}"]`)?.scrollIntoView();
});
previous.addEventListener('click', () => void showPdfPage(Number(pageNumber.value) - 1));
next.addEventListener('click', () => void showPdfPage(Number(pageNumber.value) + 1));
pageNumber.addEventListener('change', () => {
  if (pageNumber.value === '') pageNumber.value = current?.page || 1;
  void showPdfPage(Number(pageNumber.value));
});
pane.addEventListener('scroll', scheduleSave, { passive: true });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) void savePosition();
});
function redrawPdf() {
  if (!pdf || !current) return;
  const pending = current.pendingPdfPosition;
  if (pending) return void showPdfPage(pending.page, pending.scroll, pending.left, pending.center);
  const surface = body.firstElementChild?.getBoundingClientRect();
  if (!surface?.width) return;
  const bounds = pane.getBoundingClientRect();
  const center = {
    x: (bounds.left + pane.clientWidth / 2 - surface.left) / surface.width,
    y: (bounds.top + pane.clientHeight / 2 - surface.top) / surface.height,
  };
  void showPdfPage(current.page, pane.scrollTop, pane.scrollLeft, center);
}
zoomMenu.addEventListener('change', redrawPdf);
function stepZoom(increase) {
  const percent = Number(zoomMenu.value) || renderedPercent;
  const step = increase ? zoomSteps.find(n => n > percent) : zoomSteps.findLast(n => n < percent);
  if (!step) return;
  zoomMenu.value = String(step);
  redrawPdf();
}
zoomOut.addEventListener('click', () => stepZoom(false));
zoomIn.addEventListener('click', () => stepZoom(true));
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  if (pdf) resizeTimer = setTimeout(redrawPdf, 80);
}).observe(pane);
inbox.onChange(() => { void refreshIncoming(); });
try {
  const state = await refreshIncoming();
  if (state?.weChatRetryUrl) {
    importUrl.value = state.weChatRetryUrl;
    pendingWeChatUrl = state.weChatRetryUrl;
    verifyWeChat.hidden = false;
    report('上次打开的是微信的访问验证页。请完成验证后导入文章。', true);
  }
} catch (error) {
  feedback(error.message, true);
} finally {
  home.show(false);
}

if (window.readingAssistant.writing) {
  void import('./writing/workspace.js')
    .then(({ mountWriting }) => mountWriting({
      api: window.readingAssistant,
      feedback,
      async enter() {
        if (!workspace.hidden) await returnToShelf();
        if (!workspace.hidden) throw new Error('阅读位置已改变，请重新打开作品。');
        ++documentRequest;
        home.hide();
      },
      leave: () => home.show(false),
    }))
    .then(controller => Object.assign(writing, controller))
    .catch(error => feedback('写作暂不可用。' + error.message, true));
}

async function checkCloudShelf() {
  try {
    const result = await window.readingAssistant.refreshCloud();
    $('#pilot-status').textContent = result.message;
  } catch (error) { $('#pilot-status').textContent = error.message; }
}
$('#pilot-check').addEventListener('click', checkCloudShelf);
window.addEventListener('focus', checkCloudShelf);
window.readingAssistant.onCloudChange(async () => {
  showLibrary(await library.list());
  if (current) await refreshMarks(current.id);
});
void checkCloudShelf();
