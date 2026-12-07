import { createDiscussionPanel } from './discussion-panel.js';

const library = window.readingAssistant.library;
const $ = selector => document.querySelector(selector);
const shelf = $('.shelf');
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
const body = $('#document-body');
const source = $('#document-source');
const chapterControl = $('#chapter-control');
const chapterSelect = $('#chapter-select');
const pdfControls = $('#pdf-controls');
const pageNumber = $('#page-number');
const previous = $('#previous-page');
const next = $('#next-page');

const labels = { web: '网页文章', txt: 'TXT', pdf: 'PDF' };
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
let readingWidth = 0;
const discussion = createDiscussionPanel(jumpToSource);

/** 打开讨论中的书架引文或已固定到 GitHub 提交的项目笔记。 */
async function jumpToSource(citation) {
  if (citation.kind === 'project') {
    await library.openLink(citation.url);
    return;
  }
  await openDocument(citation.document, { keepDiscussion: true });
  if (current?.id !== citation.document) throw new Error('无法打开引用资料。');
  if (citation.page && pdf) await showPdfPage(citation.page, citation.scroll || 0);
  else if (typeof citation.scroll === 'number') pane.scrollTop = citation.scroll;
  const needle = citation.text.normalize('NFKC').replace(/\s+/g, '').slice(0, 45);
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
  chapterSelect.replaceChildren(new Option('跳转到…', ''), ...headings.map((heading, index) => {
    const anchor = `reading-heading-${index}`;
    heading.dataset.readerAnchor = anchor;
    return new Option(heading.textContent.trim().slice(0, 90), anchor);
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

/** 更换 PDF 页码并在页面可阅读后持久化位置。 */
async function showPdfPage(value, scroll = 0) {
  if (!pdf || !current || !Number.isInteger(value)) return;
  const id = current.id;
  const request = ++pageRequest;
  const page = Math.max(1, Math.min(value, pdf.pageCount));
  pageNumber.value = page;
  previous.disabled = page <= 1;
  next.disabled = page >= pdf.pageCount;
  readerStatus.textContent = `正在打开第 ${page} 页…`;
  try {
    await pdf.show(page);
    if (request !== pageRequest || current?.id !== id) return;
    current.page = page;
    pane.scrollTop = scroll;
    readerStatus.textContent = `第 ${page} 页，共 ${pdf.pageCount} 页`;
    await savePosition();
  } catch {
    if (request === pageRequest && current?.id === id) readerStatus.textContent = '无法打开该 PDF 页面。';
  }
}

/** 加载选中的文档，恢复它的页码和滚动位置。 */
async function openDocument(id, { keepDiscussion = false } = {}) {
  if (current?.id === id && !transitioning) return;
  await savePosition();
  const request = ++documentRequest;
  pageRequest += 1;
  transitioning = true;
  const previousPdf = pdf;
  pdf = null;
  readerStatus.textContent = '正在打开资料…';
  try {
    await previousPdf?.close();
    const contents = await library.get(id);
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
    $('#current-kind').textContent = labels[item.kind];
    $('#document-title').textContent = item.title;
    source.replaceChildren();
    showShelf();

    if (item.kind === 'web') {
      const link = document.createElement('a');
      link.href = item.source;
      link.textContent = new URL(item.source).hostname;
      source.append(link);
      if (item.byline) source.append(` · ${item.byline}`);
      body.innerHTML = contents.body.html;
      const firstTitle = body.querySelector('h1, h2');
      if (firstTitle?.textContent.trim() === item.title) firstTitle.remove();
      showChapters([...body.querySelectorAll('h1,h2,h3,h4')]);
    } else if (item.kind === 'txt') {
      source.textContent = `${item.filename} · ${item.encoding.toUpperCase()}`;
      showText(contents.body.text);
    } else {
      source.textContent = item.filename;
      const { openPdf } = await import('./pdf-reader.js');
      const candidate = await openPdf(contents.bytes, body);
      if (request !== documentRequest) {
        await candidate.close();
        return;
      }
      pdf = candidate;
      pageNumber.max = pdf.pageCount;
      $('#page-total').textContent = `/ ${pdf.pageCount}`;
      pdfControls.hidden = false;
      await showPdfPage(current.page, location?.scroll || 0);
    }
    if (request !== documentRequest) return;
    pane.scrollTop = location?.scroll || 0;
    if (!pdf) readerStatus.textContent = '';
    transitioning = false;
    discussion.setDocument(item, keepDiscussion);
    await savePosition();
  } catch (error) {
    if (request !== documentRequest) return;
    transitioning = false;
    current = undefined;
    discussion.setDocument(undefined);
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
  let latest;
  let imported = 0;
  let duplicates = 0;
  try {
    for (const entry of entries) {
      report(progress);
      try {
        const { data, error, code } = await importer(entry);
        if (error) {
          errors.push(error);
          if (code === 'WECHAT_VERIFICATION_REQUIRED') pendingWeChatUrl = entry;
          continue;
        }
        latest = data.item;
        if (data.duplicate) duplicates += 1;
        else imported += 1;
      } catch (error) {
        errors.push(error.message);
      }
    }
    if (latest) {
      ({ items } = await library.list());
      showShelf();
      await openDocument(latest.id);
    }
    const outcome = [imported && `已导入 ${imported} 份资料`, duplicates && `${duplicates} 份资料已在书架`,
      errors.length && errors.join(' ')].filter(Boolean);
    report(outcome.join('。'), errors.length > 0);
  } catch (error) {
    report(error.message, true);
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
  shelf.classList.add('dropping');
});
window.addEventListener('dragleave', event => {
  if (!event.relatedTarget) shelf.classList.remove('dropping');
});
window.addEventListener('drop', event => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  shelf.classList.remove('dropping');
  const paths = [...event.dataTransfer.files].map(library.filePath).filter(Boolean);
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
new ResizeObserver(entries => {
  const width = Math.round(entries[0].contentRect.width);
  if (width === readingWidth) return;
  readingWidth = width;
  clearTimeout(resizeTimer);
  if (pdf && current && !transitioning) {
    resizeTimer = setTimeout(() => {
      if (pdf && current && !transitioning) void showPdfPage(current.page, pane.scrollTop);
    }, 80);
  }
}).observe(body);
document.addEventListener('selectionchange', () => {
  const selected = window.getSelection();
  const text = selected?.toString().trim();
  if (!text || !body.contains(selected.anchorNode) || !body.contains(selected.focusNode)) return;
  selection = text;
  readerStatus.textContent = `已选择 ${text.length} 个字符`;
  discussion.select({ text, page: current?.kind === 'pdf' ? current.page : null, scroll: pane.scrollTop });
  void savePosition();
});

try {
  const state = await library.list();
  items = state.items;
  showShelf();
  if (state.active && items.some(item => item.id === state.active)) await openDocument(state.active);
  if (state.weChatRetryUrl) {
    importUrl.value = state.weChatRetryUrl;
    pendingWeChatUrl = state.weChatRetryUrl;
    verifyWeChat.hidden = false;
    report('上次打开的是微信的访问验证页。请完成验证后导入文章。', true);
  }
} catch (error) {
  report(error.message, true);
}
