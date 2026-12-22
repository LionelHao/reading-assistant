import assert from 'node:assert/strict';
import { cp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// 原有扫描件的第三页为空白。单独构造两幅有原生文字的 PDF，页缝两侧均留有未选正文。
function continuationPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R 10 0 R] /Count 4 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const pages = ['First page.', 'Before. The last boat', 'arrived at dawn. After.', 'Final page.'];
  for (const [index, line] of pages.entries()) {
    const footer = index === 1 ? 'BT /F1 12 Tf 235 14 Td (30) Tj ET\n' : '';
    const stream = `BT /F1 20 Tf 48 ${index === 1 ? 68 : 580} Td (${line}) Tj ET\n` + footer;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 640] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    );
  }
  let data = '%PDF-1.4\n';
  let offsets = '0000000000 65535 f \n';
  for (const [index, object] of objects.entries()) {
    offsets += String(data.length).padStart(10, '0') + ' 00000 n \n';
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const size = objects.length + 1;
  return (
    data +
    `xref\n0 ${size}\n${offsets}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${data.length}\n%%EOF\n`
  );
}

// 在启动隔离窗口前用真实导入器准备资料，避免放开 Electron 进程的网络和子进程限制。
export async function prepareReaderSpreads(root, project) {
  const { createLibrary } = await import('../../src/main/library.js');
  const library = createLibrary(join(root, 'samples'));
  const { writeEpub } = await import('./epub.js');
  const flow = createLibrary(join(root, 'flow'));
  const content = '桥下是清澈的河水，岸边的柳树刚刚长出嫩芽。'.repeat(260);
  await writeFile(join(root, 'flow.txt'), content);
  await writeEpub(join(root, 'flow.epub'), {
    'OPS/text/a 1.xhtml': '<html><body><p>' + content + '</p></body></html>',
  });
  const url = 'https://reading.example/flow';
  const ids = {
    txt: (await flow.addFile(join(root, 'flow.txt'))).item.id,
    epub: (await flow.addFile(join(root, 'flow.epub'))).item.id,
    web: (
      await flow.addArticle({
        title: '河边',
        source: url,
        finalUrl: url,
        html: '<h1>河边</h1><p>' + content + '</p>',
        text: content,
      })
    ).item.id,
  };
  await writeFile(join(root, 'flow.json'), JSON.stringify(ids));
  const pdf = await library.addFile(join(project, 'tests/fixtures/scanned-table.pdf'));
  assert.equal(pdf.item.pageCount, 3);
  const continuation = join(root, 'continuation.pdf');
  await writeFile(continuation, continuationPdf());
  assert.equal((await library.addFile(continuation)).item.pageCount, 4);
  const source = 'https://reading.example/library';
  const image = await readFile(join(project, 'src/renderer/assets/reading-hero.jpg'), 'base64');
  const paragraphs = [
    '街角的小图书馆有两道门。一道朝着车站，一道通向河边的石阶。去车站赶早班车的人把书还在前门，放学的孩子从后门跑进来借。',
    '两道门之间，搁着一张榆木长桌。夏天一到，管理员就把桌子抬到窗边，打开窗，让河面上的风吹进来。',
    '长桌的一头有一只饼干盒，里面是还书时掉下来的书签。我坐在那里翻了一下午，找到三张车票，一片枫叶，还有一封写给明年的信。',
    '孩子们认得那片叶子。他们把我领到河边，给我看那棵树。细长的枝条伸向水面，一只小船经过，树梢就在水里轻轻晃了一下。',
    '“这一页看完了。”一个孩子说。他指的是小船划过去以后，水面上重新合拢的倒影。',
    '下午四点，管理员搬来一把木梯，站在上面换墙上的日历。最后一张纸翻过去，露出一幅旧地图。',
    '地图上的河比现在宽。桥还没有修好，画地图的人在两岸各点了一颗蓝点，标出了渡口。',
    '有人说，过河的船每隔半小时才来一班。等船的人常到馆里读几页书，把下一班船也等了过去。',
  ];
  const sections = ['河边的长桌', '旧地图上的渡口', '最后一班船'];
  const html = sections
    .map(
      (title, i) =>
        '<h2>' +
        title +
        '</h2>' +
        paragraphs
          .slice(i)
          .map((text) => '<p>' + text + '</p>')
          .join(''),
    )
    .join('');
  await library.addArticle({
    title: '小图书馆的两道门',
    byline: '河岸随笔',
    webCover: Buffer.from(image, 'base64'),
    source,
    finalUrl: source,
    html: '<img src="data:image/jpeg;base64,' + image + '" alt="书桌"/>' + html,
    text: html.replace(/<[^>]+>/gu, '\n').trim(),
  });
}

// 通过真实书架打开，按物理页而非画布数量验证文字层和标记。
async function exercise(api, { action, mac }) {
  const doc = globalThis.document;
  const get = (selector) => doc.querySelector(selector);
  const pageCount = action === 'continue' || action.startsWith('personal-') ? 4 : 3;
  const pdfId = (await api.library.list()).items.find(
    (item) => item.kind === 'pdf' && item.pageCount === pageCount,
  ).id;
  const frame = () => new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
  async function until(ready) {
    const deadline = Date.now() + 6500;
    while (!ready()) {
      if (Date.now() > deadline)
        throw Error(action + ' 等待超时 ' + ready + ' ' + get('#reader-status').textContent);
      await frame();
    }
    await frame();
  }
  async function open(kind) {
    await until(() => !get('#shelf-home').hidden);
    get('[data-filter="' + kind + '"]').click();
    const card = kind === 'pdf' ? '[data-book="' + pdfId + '"]' : '[data-book]';
    await until(() => get(card));
    if (kind === 'pdf' && pageCount === 3) {
      // Covers load only when a book enters the scrolling shelf's viewport.
      get(card).scrollIntoView({ block: 'center', behavior: 'instant' });
      await frame();
      await frame();
      await until(() => get(card + ' .book-cover img')?.naturalWidth === 640);
      if (get(card + ' .book-cover svg')) throw Error('PDF 首页上仍有模板排字');
    }
    get(card).click();
    await until(
      () => !get('#reader-view').hidden && get('.source-' + kind) && !get('#open-discussion').disabled,
    );
  }
  const pages = () => [...doc.querySelectorAll('.source-pdf > .pdf-page')];
  const numbers = () =>
    pages()
      .map((node) => node.dataset.page)
      .join(',');
  const turn = (selector) => get('#reader-view ' + selector).click();
  const second = '.source-pdf > [data-page="2"] .textLayer span';
  if (action === 'web') {
    get('#writing-back').click();
    await until(() => !get('#shelf-home').hidden);
    get('[data-filter="all"]').click();
    await until(() => get('.book-cover.web-cover img')?.naturalHeight === 514);
    const web = get('.book-cover.web-cover');
    const picture = web.querySelector('img');
    const other = get('.book-cover:not(.web-cover)').getBoundingClientRect();
    const frame = web.getBoundingClientRect();
    const art = picture.getBoundingClientRect();
    // Equal grid tracks can differ by one Chromium layout unit. Integer offsets can round in opposite directions.
    if (
      web.querySelector('svg') ||
      picture.naturalWidth !== 400 ||
      !art.width ||
      art.width !== frame.width ||
      art.height !== frame.height ||
      Math.abs(art.width - other.width) > 1 / 64 ||
      Math.abs(art.height - other.height) > 2 / 64 ||
      Math.abs(art.height - (art.width * 257) / 200) > 1 / 64
    )
      throw Error('网页封面应与其他封面等大，不重复排字' + JSON.stringify({ art, frame, other }));
    await open('web');
    const img = get('.source-web img');
    await until(() => get('#reading-pane .spread-paper')?.dataset.columns === '2' && img?.naturalWidth);
    const box = img.getBoundingClientRect();
    const paper = get('#reading-pane .spread-paper').getBoundingClientRect();
    if (
      !box.width ||
      box.left < paper.left ||
      box.right > paper.left + paper.width / 2 ||
      box.top < paper.top ||
      box.bottom > paper.bottom
    )
      throw Error('网页插图不完整');
  } else if (action === 'pdf') {
    const chapters = get('#chapter-select');
    chapters.selectedIndex = 2;
    chapters.dispatchEvent(new globalThis.Event('change'));
    const start = () => get('#reading-pane .spread-paper')?.dataset.start;
    await until(() => Number(start()) > 0);
    const original = start();
    turn('#back-to-shelf');
    await open('web');
    await until(() => start() === original);
    turn('#back-to-shelf');
    await open('pdf');
    await until(() => numbers() === '1,2' && get(second));
    const [left, right] = pages().map((page) => page.getBoundingClientRect());
    const bounds = get('#reading-pane').getBoundingClientRect();
    if (
      !left.width ||
      !right.width ||
      left.right > right.left + 1 ||
      left.left < bounds.left - 1 ||
      right.right > bounds.right + 1 ||
      pages().some((page) => !page.querySelector('canvas')?.width)
    )
      throw Error('双页 PDF 未并排显示原页');
    const reduced = globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (get('#reader-view .spread-effect')?.dataset.effect !== (reduced ? 'none' : 'slide'))
      throw Error('PDF 默认动效不符');
    if (mac && !pages()[0].querySelector('.textLayer').textContent.includes('扫描版测试'))
      throw Error('左页 OCR 文字丢失');
    const line = doc.createRange();
    line.selectNodeContents(get(second));
    const { left: x, top, width, height } = line.getBoundingClientRect();
    // 只取字行中部，避免把下划线当成原文笔画。capturePage 使用逻辑像素。
    return {
      x: Math.ceil(x),
      y: Math.ceil(top + height * 0.1),
      width: Math.floor(width),
      height: Math.floor(height * 0.6),
    };
  } else if (action === 'mark') {
    const range = doc.createRange();
    range.selectNodeContents(get(second));
    const expected = range.toString().trim();
    if (expected !== 'Existing native text.') throw Error('右页原生文字错误');
    globalThis.getSelection().removeAllRanges();
    globalThis.getSelection().addRange(range);
    await until(() => !get('#selection-actions').hidden);
    get('#highlight-selection').click();
    const mark = () => get('#discussion-marks button');
    await until(() => mark());
    const [{ anchor }] = await api.discussion.list(pdfId);
    if (
      anchor.page !== 2 ||
      anchor.start !== 0 ||
      anchor.end !== expected.length ||
      anchor.text !== expected ||
      anchor.sourcePrefix ||
      mark().getBoundingClientRect().left < pages()[1].getBoundingClientRect().left
    )
      throw Error('选区偏移或标记未绑定第二页');
    // 讨论收窄阅读区后仍对照右页，关闭后回到原幅。
    mark().click();
    await until(() => !get('#discussion-panel').hidden && numbers() === '2' && mark());
    if (!get('#discussion-anchor').textContent.includes(expected)) throw Error('PDF 选文对照错页');
    turn('#close-discussion');
    await until(() => numbers() === '1,2' && mark());
    const zoom = get('#pdf-zoom');
    const setZoom = (value) => {
      zoom.value = value;
      zoom.dispatchEvent(new globalThis.Event('change'));
    };
    const pane = get('#reading-pane');
    const ready = () => !get('.pdf-host').hasAttribute('aria-busy');
    setZoom('150');
    await until(() => ready() && pane.scrollWidth > pane.clientWidth && mark());
    if (mark().getBoundingClientRect().left < pages()[1].getBoundingClientRect().left)
      throw Error('缩放后的 PDF 标注错位');
    setZoom('width');
    setZoom('page');
    await until(() => ready() && pane.scrollWidth === pane.clientWidth && mark());
    turn('#next-page');
    if (!globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches)
      await until(
        () =>
          get('.pdf-window.spread-moving .pdf-incoming canvas') &&
          get('.pdf-window')
            .getAnimations({ subtree: true })
            .filter((a) => a.animationName?.startsWith('slide-') && a.currentTime > 0 && a.currentTime < 1000)
            .length === 2,
      );
    await until(() => numbers() === '3' && get('#next-page').disabled && !mark());
    turn('#back-to-shelf');
    await open('pdf');
    await until(() => numbers() === '3' && get('#page-number').value === '3');
    turn('#previous-page');
    await until(() => numbers() === '1,2' && mark());
    turn('.spread-layout');
    await until(() => pages().length === 1);
    const input = get('#page-number');
    input.value = '2';
    input.dispatchEvent(new globalThis.Event('change'));
    await until(() => numbers() === '2' && mark());
    turn('.spread-layout');
    await until(() => numbers() === '1,2' && mark());
    for (const value of ['3', '1', '2']) {
      input.value = value;
      input.dispatchEvent(new globalThis.Event('change'));
    }
    await until(() => ready() && numbers() === '1,2' && input.value === '2' && mark());
    // 第三页没有字层内容，不能把前一页选文保存成跨页划线。
    const node = get(second).firstChild;
    globalThis.getSelection().setBaseAndExtent(node, 0, node, node.length);
    await until(() => !get('#selection-actions').hidden && !get('#continue-selection').hidden);
    get('#continue-selection').click();
    await until(() => numbers() === '3' && get('#app-feedback').textContent.includes('没有可选文字'));
    if (get('#pdf-continuation-caret') || (await api.discussion.list(pdfId)).length !== 1)
      throw Error('空白页残留续选或写入了新划线');
    turn('#previous-page');
    await until(() => numbers() === '1,2' && mark());
    input.value = '2';
    input.dispatchEvent(new globalThis.Event('change'));
    await until(() => ready() && input.value === '2' && mark());
  } else if (action === 'cross') {
    const records = () => api.discussion.list(pdfId);
    const old = get('.reading-mark').dataset.discussion;
    const left = () => pages()[0].querySelector('.textLayer span:last-child').firstChild;
    const start = Math.max(0, left().length - 4);
    const parts = [left().data.slice(start).trim(), 'Existing'];
    const text = parts.join('\n');
    // 预览和保存之间布局会切换，必须从新一幅重新取得文字节点。
    async function select(reverse) {
      const right = get(second).firstChild;
      const selection = globalThis.getSelection();
      if (reverse) selection.setBaseAndExtent(right, parts[1].length, left(), start);
      else selection.setBaseAndExtent(left(), start, right, parts[1].length);
      await until(() => !get('#selection-actions').hidden);
    }
    await select(false);
    get('#discuss-selection').click();
    await until(() => pages().length === 1 && get('#discussion-anchor').textContent === text);
    if (!get('#excerpt-length').textContent.includes('第 1–2 页')) throw Error('跨页摘录页码错误');
    turn('#view-excerpt');
    if (
      get('#excerpt-body').textContent !== text ||
      !get('#excerpt-credit').textContent.includes('第 1–2 页')
    )
      throw Error('放大阅读丢失跨页原文');
    get('#excerpt-done').click();
    turn('#close-discussion');
    await until(() => numbers() === '1,2' && get('.reading-mark'));
    if ((await records()).length !== 1) throw Error('跨页预览取消后留下了讨论');
    await select(true);
    get('#highlight-selection').click();
    await until(() => get('.reading-mark:not([data-discussion="' + old + '"])'));
    const saved = await records();
    const mark = saved.find((item) => item.id !== old);
    if (saved.length !== 2 || mark?.anchor.text !== text || !mark.anchor.highlighted || mark.turns !== 0)
      throw Error('跨页标记未合成一条选文');
    const buttons = () => [...doc.querySelectorAll('.reading-mark[data-discussion="' + mark.id + '"]')];
    turn('#back-to-shelf');
    await open('pdf');
    for (const [index, part] of parts.entries()) {
      await until(() => numbers() === '1,2' && buttons().length >= 2);
      const surface = pages()[index];
      const page = String(index + 1);
      const { left: x, right } = surface.getBoundingClientRect();
      const button = buttons().find((node) => {
        const point = node.getBoundingClientRect().left;
        return point >= x && point < right;
      });
      if (!button) throw Error('跨页划线缺少第 ' + page + ' 页标记');
      const highlighted = [...globalThis.CSS.highlights.get('reading-discussion')];
      if (!highlighted.some((r) => surface.contains(r.startContainer) && r.toString() === part))
        throw Error('跨页原文高亮范围错误');
      button.click();
      await until(
        () => numbers() === page && buttons().length && get('#discussion-history').value === mark.id,
      );
      if (get('#discussion-anchor').textContent !== text) throw Error('重新打开后跨页摘录不完整');
      turn('#close-discussion');
    }
    await until(() => numbers() === '1,2' && buttons().length >= 2);
  } else if (action.startsWith('personal-')) {
    const ready = () => !get('.pdf-host[aria-busy="true"]');
    function point(node, i, right = false) {
      const range = doc.createRange();
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const box = range.getBoundingClientRect();
      return { x: Math.round(right ? box.right - 1 : box.left + 1), y: Math.round(box.top + box.height / 2) };
    }
    if (action === 'personal-start' || action === 'personal-back') {
      if (action === 'personal-start') await open('pdf');
      await until(() => numbers() === '1,2' && ready() && get(second) && !get('.pdf-window[data-extending]'));
      const node = get(second).firstChild;
      const mid = point(node, node.length - 1, true);
      return [
        point(node, 'Before. '.length),
        mid,
        { x: Math.round(pages()[1].getBoundingClientRect().right - 2), y: mid.y },
      ];
    }
    if (action === 'personal-next') {
      await until(() => numbers() === '3,4' && ready() && !get('.pdf-window[data-extending]'));
      const end = point(
        pages()[0].querySelector('.textLayer span').firstChild,
        'arrived at dawn.'.length - 1,
        true,
      );
      return [end, { x: Math.round(pages()[0].getBoundingClientRect().left + 2), y: end.y }];
    }
    if (action === 'personal-extended' || action === 'personal-shortened') {
      const expected = action === 'personal-extended' ? 'arrived at dawn.' : 'The last boat';
      await until(() =>
        [...globalThis.CSS.highlights.get('pdf-continuation')].some((range) => range.toString() === expected),
      );
      return;
    }
    try {
      await until(() => get('.reading-mark[data-highlight][data-page="3"]'));
    } catch (error) {
      throw Error(
        error.message +
          ' ' +
          get('#app-feedback').textContent +
          ' ' +
          get('.hl-notice')?.textContent +
          ' ' +
          JSON.stringify((await api.highlights.read()).marks.filter((m) => m.sourceId === pdfId)),
      );
    }
    const personal = (await api.highlights.read()).marks.filter(
      (mark) => mark.kind === 'book' && mark.sourceId === pdfId,
    );
    const [a, b] = personal[0]?.parts || [];
    if (
      personal.length !== 1 ||
      personal[0].parts.length !== 2 ||
      a.page !== 2 ||
      a.start !== 8 ||
      a.text !== 'The last boat\n30' ||
      b.page !== 3 ||
      b.start !== 0 ||
      b.text !== 'arrived at dawn.' ||
      !globalThis.getSelection().isCollapsed ||
      !get('#selection-actions').hidden ||
      (await api.discussion.list(pdfId)).length !== 1
    )
      throw Error('PDF 外缘连续划线丢失页码或换行，或误建讨论 ' + JSON.stringify(personal));
    const shared = (selector) => {
      const node = get(selector + '[data-highlight-source="book"]');
      if (!node) return false;
      const shown = [...globalThis.CSS.highlights]
        .filter(([name]) => name.startsWith('personal-mark-'))
        .flatMap(([, ranges]) => [...ranges])
        .filter((range) => node.contains(range.startContainer));
      return shown.map((range) => range.toString()).join('\n') === 'The last boat\narrived at dawn.';
    };
    get('.reading-mark[data-discussion][data-page="3"]').click();
    await until(() => shared('#discussion-anchor'));
    turn('#view-excerpt');
    await until(() => shared('#excerpt-body'));
    get('#excerpt-done').click();
    turn('#close-discussion');
    await until(() => numbers() === '3,4' && ready());
    turn('#back-to-shelf');
    await until(() => !get('#shelf-home').hidden);
  } else if (action === 'continue') {
    const records = () => api.discussion.list(pdfId);
    const visible = (selector) => Boolean(get(selector)?.getClientRects().length);
    const content = (page) => get('.source-pdf > [data-page="' + page + '"] .textLayer span').firstChild;
    const tail = 'The last boat';
    const head = 'arrived at dawn.';
    async function select(page, start, end) {
      const node = content(page);
      globalThis.getSelection().setBaseAndExtent(node, start, node, end);
      await until(() => visible('#selection-actions') && get('#page-number').value === String(page));
    }
    async function begin() {
      await until(() => numbers() === '1,2' && !get('.pdf-host[aria-busy="true"]'));
      if (!pages()[1].textContent.endsWith('30')) throw Error('缺少测试页码');
      await select(2, 'Before. '.length, content(2).length);
      await until(() => visible('#continue-selection'));
      get('#continue-selection').click();
      await until(() => numbers() === '3,4' && visible('#pdf-continuation-caret'));
      if (visible('#finish-selection')) throw Error('尚未续选就允许完成');
    }
    async function drag(end) {
      const node = content(3);
      const range = doc.createRange();
      function point(type, i) {
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const box = range.getBoundingClientRect();
        node.parentElement.dispatchEvent(
          new globalThis.PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerType: 'mouse',
            pointerId: 1,
            isPrimary: true,
            button: 0,
            buttons: type === 'pointerup' ? 0 : 1,
            clientX: type === 'pointerdown' ? box.left + 1 : box.right - 1,
            clientY: box.top + box.height / 2,
          }),
        );
      }
      point('pointerdown', 0);
      point('pointermove', end - 1);
      point('pointerup', end - 1);
      await until(() => visible('#finish-selection'));
    }
    await open('pdf');
    await until(() => numbers() === '1,2');
    await select(2, 0, 'Before.'.length);
    if (visible('#continue-selection')) throw Error('选文未到页尾却出现续选按钮');
    await begin();
    await drag('arrived'.length);
    get('#cancel-continuation').click();
    await until(() => !visible('#finish-selection') && !visible('#pdf-continuation-caret'));
    if ((await records()).length) throw Error('取消续选留下了标注');
    await select(4, 0, content(4).length);
    if (visible('#continue-selection')) throw Error('最后一页不应继续翻页');
    globalThis.getSelection().removeAllRanges();
    await until(() => !visible('#selection-actions'));
    turn('#previous-page');
    await begin();
    await drag('arrived'.length);
    await drag(head.length);
    if ((await records()).length) throw Error('点击完成前提前保存了续选');
    get('#finish-selection').click();
    await until(() => numbers() === '3,4' && get('.reading-mark[data-page="3"]'));
    const saved = await records();
    const { anchor, id } = saved[0];
    const text = tail + '\n' + head;
    if (saved.length !== 1 || anchor.text !== text || !anchor.highlighted || anchor.page !== 2)
      throw Error('续选未按原页顺序保存为一条划线');
    turn('#back-to-shelf');
    await open('pdf');
    for (const [page, part] of [
      [3, head],
      [2, tail],
    ]) {
      const mark = '.reading-mark[data-discussion="' + id + '"][data-page="' + page + '"]';
      await until(() => pages().length === 2 && get(mark));
      const ranges = [...globalThis.CSS.highlights.get('reading-discussion')];
      if (ranges.length !== 1 || ranges[0].toString() !== part) throw Error('续选高亮未按原页恢复');
      get(mark).click();
      await until(() => numbers() === String(page) && get('#discussion-history').value === id);
      if (
        get('#discussion-anchor').textContent !== text ||
        !get('#excerpt-length').textContent.includes('第 2–3 页')
      )
        throw Error('跨屏选文的讨论或摘录与原文不符');
      turn('#discussion-origin');
      await until(() => pages().length === 2 && get(mark) && get('#page-number').value === String(page));
      if (page === 3) turn('#previous-page');
    }
    turn('#back-to-shelf');
    await until(() => !get('#shelf-home').hidden);
  } else if (action === 'narrow') {
    await until(() => numbers() === '2' && get('#discussion-marks button'));
  } else {
    await until(() => numbers() === '1,2' && get('#discussion-marks button'));
    turn('#back-to-shelf');
    await until(() => !get('#shelf-home').hidden);
  }
}

// 直接读 PDF 画布会漏掉上层遮挡。比较同一位置合成后的像素，不假定屏幕倍率。
function checkPdfHighlight(before, after) {
  assert.equal(after.length, before.length);
  let ink = 0;
  let visible = 0;
  let yellow = 0;
  for (let i = 0; i < before.length; i += 4) {
    if (before[i + 1] < 115) {
      ink++;
      if (after[i + 1] < 145) visible++;
    } else if (before[i + 1] > 230 && after[i + 1] > 210 && after[i + 2] - after[i] > 30) {
      yellow++;
    }
  }
  assert(ink > 20, 'PDF 截图未覆盖原文字形');
  assert(visible >= ink * 0.9, `PDF 划线遮住原字，仍可见的笔画像素 ${visible}/${ink}`);
  assert(yellow > (before.length / 4) * 0.25, 'PDF 划线缺少黄色底色');
}

// 080 用排版后的真实字符位置找栏界，避免依赖屏幕尺寸、字体或固定页码。
async function exerciseFlow(api, { kind, id, prepare }) {
  const doc = globalThis.document;
  const get = (selector) => doc.querySelector(selector);
  const frame = () => new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
  async function until(test) {
    const deadline = Date.now() + 4500;
    while (!test()) {
      if (Date.now() > deadline)
        throw Error(kind + ' 080 等待超时 ' + test + ' ' + get('#app-feedback').textContent);
      await frame();
    }
    await frame();
  }
  const paper = () => get('#reading-pane .spread-paper');
  const records = () => api.discussion.list(id);
  const card = '[data-book="' + id + '"]';
  async function open() {
    await until(() => !get('#shelf-home').hidden);
    get('[data-filter="' + kind + '"]').click();
    await until(() => get(card));
    get(card).click();
    await until(() => paper() && !get('#open-discussion').disabled && get('.source-' + kind));
  }
  if (prepare) await open();
  const body = get('.source-' + kind);
  const walker = doc.createTreeWalker(body, globalThis.NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode()) && node.length < 4001) {
    /* 找到合成段落 */
  }
  if (!node) throw Error(kind + ' 合成段落缺失');
  const rect = (i) => {
    const range = doc.createRange();
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    return range.getBoundingClientRect();
  };
  function boundary(columns) {
    const box = paper().getBoundingClientRect();
    const x = box.left + (columns * box.width) / Number(paper().dataset.columns);
    let a = 0,
      b = node.length;
    while (a < b) {
      const i = Math.floor((a + b) / 2);
      if (rect(i).left >= x) b = i;
      else a = i + 1;
    }
    return a;
  }
  const selected = globalThis.getSelection();
  async function select(a, b) {
    selected.removeAllRanges();
    await until(() => get('#selection-actions').hidden);
    selected.setBaseAndExtent(node, a, node, b);
    await until(() => !get('#selection-actions').hidden);
  }
  const toggle = () => get('#reader-view .spread-layout').click();
  const same = boundary(1);
  if (prepare) {
    const start = rect(same - 6);
    const end = rect(same + 6);
    return [
      { x: Math.round(start.left + 2), y: Math.round(start.top + start.height / 2) },
      { x: Math.round(end.right - 2), y: Math.round(end.top + end.height / 2) },
    ];
  }
  // 101：真实鼠标拖选后直接保存。随后另用程序选区验证旧标注和手动续选的兼容性。
  await until(
    () => selected.isCollapsed && doc.querySelectorAll('.reading-mark[data-highlight]').length >= 2,
  );
  const snapshot = await api.highlights.read();
  const personal = snapshot.marks.filter((mark) => mark.kind === 'book' && mark.sourceId === id);
  const leading = doc.createRange();
  leading.selectNodeContents(body);
  leading.setEnd(node, 0);
  const offset = leading.toString().length;
  if (
    personal.length !== 1 ||
    personal[0].parts.length !== 1 ||
    personal[0].parts[0].start !== offset + same - 6 ||
    personal[0].parts[0].end !== offset + same + 7 ||
    personal[0].parts[0].text !== node.data.slice(same - 6, same + 7) ||
    !get('#selection-actions').hidden ||
    (await records()).length
  )
    throw Error(kind + ' 鼠标跨栏划线与原文不符，或选完后误弹栏、误建讨论');
  selected.setBaseAndExtent(node, 0, node, 4001);
  await frame();
  await frame();
  if (!get('#selection-actions').hidden) throw Error('超长划线被截断');
  for (const reverse of [false, true]) {
    const ends = [same - 6, same + 7];
    if (reverse) ends.reverse();
    await select(...ends);
    if (!get('#continue-selection').hidden) throw Error('同屏跨页不应再续选');
    get('#highlight-selection').click();
    await until(
      () => selected.isCollapsed && doc.querySelectorAll('.reading-mark[data-discussion]').length >= 2,
    );
  }
  const initial = await records();
  if (initial.length !== 1 || initial[0].anchor.text !== node.data.slice(same - 6, same + 7))
    throw Error('同屏双向划线未合并');
  toggle();
  await until(() => paper().dataset.columns === '1');
  const single = boundary(1);
  await select(single - 7, single);
  await until(() => !get('#continue-selection').hidden);
  get('#continue-selection').click();
  await until(() => get('#pdf-continuation-caret'));
  doc.dispatchEvent(new globalThis.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => !get('#pdf-continuation-caret'));
  if ((await records()).length !== 1) throw Error('取消后误存');
  toggle();
  await until(() => paper().dataset.columns === '2' && paper().dataset.start === '0');
  const edge = boundary(2);
  await select(edge - 8, edge - 1);
  if (!get('#continue-selection').hidden) throw Error('未到页尾');
  await select(edge - 8, edge);
  await until(() => !get('#continue-selection').hidden);
  get('#continue-selection').click();
  await until(() => get('#pdf-continuation-caret') && paper().dataset.start === '2');
  for (const count of [3, 7]) {
    const box = rect(edge + count - 1);
    const x = box.right - 1,
      y = (box.top + box.bottom) / 2;
    for (const type of ['pointerdown', 'pointerup']) {
      doc
        .elementFromPoint(x, y)
        .dispatchEvent(
          new globalThis.PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 2 }),
        );
    }
    await until(() => !get('#finish-selection').hidden);
  }
  if ((await records()).length !== 1) throw Error('点击完成前误存');
  get('#finish-selection').click();
  await until(() => !get('#pdf-continuation-caret') && get('.reading-mark'));
  const saved = await records();
  const match = saved.find((record) => record.anchor.text === node.data.slice(edge - 8, edge + 7));
  if (saved.length !== 2 || !match?.anchor.highlighted || match.anchor.end - match.anchor.start !== 15)
    throw Error(kind + ' 续选未保存为原文 ' + JSON.stringify(saved.map((r) => r.anchor.text)));
  const mark = '.reading-mark[data-discussion="' + match.id + '"]';
  get('#back-to-shelf').click();
  await open();
  await until(() => get(mark));
  get('#reading-pane .spread-prev').click();
  await until(() => paper().dataset.start === '0' && get(mark));
  get(mark).click();
  await until(() => get('#discussion-history').value === match.id);
  get('#discussion-origin').click();
  await until(() => get(mark));
  get('#back-to-shelf').click();
  await until(() => !get('#shelf-home').hidden);
}

export async function checkReaderSpreads({ root, window, contents, invoke, checkSpread, checkToolbar }) {
  const size = window.getSize();
  const mac = process.platform === 'darwin';
  const run = (action) => invoke(exercise, { action, mac });
  const toolbar = async () => {
    if (mac) await invoke(checkToolbar, '.reader-toolbar');
  };
  async function capture(kind) {
    if (!process.env.READING_CHECK_WRITING) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
    await writeFile(join(root, kind + '-preview.png'), (await contents.capturePage()).toPNG());
  }
  try {
    const samples = join(root, 'samples/documents');
    for (const id of await readdir(samples)) {
      assert.match(id, /^[a-f0-9]{64}$/u);
      await cp(join(samples, id), join(root, 'userData/library/documents', id), {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
    }
    contents.send('cloud:changed');
    window.setSize(1140, 790);
    await run('web');
    await toolbar();
    await capture('web');
    console.log('WEB_SPREAD_075_OK', await invoke(checkSpread, 'reader'));
    const line = await run('pdf');
    await toolbar();
    await capture('pdf');
    const before = (await contents.capturePage(line)).toBitmap();
    await run('mark');
    checkPdfHighlight(before, (await contents.capturePage(line)).toBitmap());
    if (mac) {
      await run('cross');
      console.log('PDF_SELECTION_077_OK');
    }
    window.setSize(640, 460);
    await run('narrow');
    await toolbar();
    window.setSize(1140, 790);
    await run('wide');
    console.log('PDF_SPREAD_075_OK');
    await run('continue');
    console.log('PDF_CONTINUATION_078_OK');
    const [start, mid, edge] = await run('personal-start');
    const move = (point) =>
      contents.sendInputEvent({ type: 'mouseMove', ...point, button: 'left', modifiers: ['leftButtonDown'] });
    contents.sendInputEvent({ type: 'mouseDown', ...start, button: 'left', clickCount: 1 });
    move(mid);
    move(edge);
    const [firstEnd, left] = await run('personal-next');
    move(firstEnd);
    await run('personal-extended');
    move(left);
    const [, back, right] = await run('personal-back');
    move(back);
    await run('personal-shortened');
    move(right);
    const [end] = await run('personal-next');
    move(end);
    contents.sendInputEvent({ type: 'mouseUp', ...end, button: 'left', clickCount: 1 });
    await run('personal-end');
    console.log('PDF_PERSONAL_101_OK');
    const ids = JSON.parse(await readFile(join(root, 'flow.json'), 'utf8'));
    for (const [kind, id] of Object.entries(ids)) {
      assert.match(id, /^[a-f0-9]{64}$/u);
      const folder = kind === 'epub' ? 'epub-' + id : id;
      await cp(join(root, 'flow/documents', folder), join(root, 'userData/library/documents', folder), {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
      contents.send('cloud:changed');
      const [from, to] = await invoke(exerciseFlow, { kind, id, prepare: true });
      contents.sendInputEvent({ type: 'mouseDown', ...from, button: 'left', clickCount: 1 });
      contents.sendInputEvent({ type: 'mouseMove', ...to, button: 'left', modifiers: ['leftButtonDown'] });
      contents.sendInputEvent({ type: 'mouseUp', ...to, button: 'left', clickCount: 1 });
      await invoke(exerciseFlow, { kind, id });
      console.log('FLOW_SELECTION_080_OK', kind);
    }
  } finally {
    window.setSize(...size);
  }
}
