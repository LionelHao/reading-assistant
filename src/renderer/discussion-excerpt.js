export function pageLabel(anchor) {
  const page = anchor?.page;
  if (!page) return '';
  const ranges = anchor.pdfRanges;
  const pair = Array.isArray(ranges) && ranges.length === 2 &&
    ranges[0]?.page === page && ranges[1]?.page === page + 1;
  return '第 ' + (pair ? page + '–' + (page + 1) : page) + ' 页';
}

/** 只展示当前讨论已有的原话。翻页、检索、回写和原文定位均由原面板负责。 */
export function createDiscussionExcerpt(getBook, origin) {
  const byId = (id) => document.getElementById(id);
  const preview = byId('excerpt-preview');
  const quote = byId('discussion-anchor');
  const count = byId('excerpt-length');
  const view = byId('view-excerpt');
  const dialog = byId('excerpt-dialog');
  const sheet = byId('excerpt-sheet');
  const smaller = byId('excerpt-smaller');
  const larger = byId('excerpt-larger');
  let owner;
  let page;
  let size = 22;

  function measure() {
    if (preview.hidden) return;
    const label = quote.scrollHeight > quote.clientHeight + 1 ? '查看全部' : '放大阅读';
    if (view.textContent !== label) view.textContent = label;
  }
  if (window.ResizeObserver) new window.ResizeObserver(measure).observe(quote);

  function scale(delta) {
    const ratio = sheet.scrollTop / Math.max(1, sheet.scrollHeight - sheet.clientHeight);
    size = Math.min(32, Math.max(18, size + delta));
    sheet.style.fontSize = size + 'px';
    byId('excerpt-size').value = size + ' px';
    smaller.disabled = size <= 18;
    larger.disabled = size >= 32;
    sheet.scrollTop = ratio * (sheet.scrollHeight - sheet.clientHeight);
  }

  preview.addEventListener('click', (event) => {
    if (preview.hidden || dialog.open || (!view.contains(event.target) && !window.getSelection()?.isCollapsed)) return;
    const book = getBook(owner);
    byId('excerpt-book').textContent = book?.title || '选区讨论';
    byId('excerpt-credit').textContent = [book?.byline, count.textContent].filter(Boolean).join('　·　');
    byId('excerpt-body').textContent = quote.textContent;
    view.focus({ preventScroll: true });
    dialog.showModal();
    sheet.scrollTop = 0;
    scale(0);
  });
  smaller.addEventListener('click', () => scale(-2));
  larger.addEventListener('click', () => scale(2));
  byId('excerpt-close').addEventListener('click', () => dialog.close());
  byId('excerpt-done').addEventListener('click', () => dialog.close());
  byId('excerpt-origin').addEventListener('click', () => {
    dialog.close();
    origin.click();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open) byId('excerpt-body').textContent = '';
  });

  // 流式更新不重置选文字号、滚动或焦点。
  return (session) => {
    const text = session?.anchor.text || '';
    const label = pageLabel(session?.anchor);
    if (owner === session?.document && page === label && quote.textContent === text) return;
    if (dialog.open) dialog.close();
    owner = session?.document;
    page = label;
    preview.hidden = quote.hidden = !text;
    quote.textContent = text;
    count.textContent = (page ? page + ' · ' : '') + Array.from(text.replace(/\s/gu, '')).length + ' 字';
    measure();
  };
}
