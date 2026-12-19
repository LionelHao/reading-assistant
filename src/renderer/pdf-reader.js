import { getDocument, PDFWorker, TextLayer } from './pdfjs/pdf.mjs';

/** 创建按页读取的 PDF 阅读器，画布保留原版面，独立文字层支持圈选。 */
export async function openPdf(id, body) {
  const port = new Worker(new URL('./pdfjs/pdf.worker.mjs', import.meta.url), { type: 'module' });
  const worker = new PDFWorker({ port });
  const assets = new URL('./pdfjs/', import.meta.url).href;
  const loading = getDocument({
    url: new URL(`./books/${id}/original.pdf`, import.meta.url).href,
    worker,
    isEvalSupported: false,
    cMapUrl: assets + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: assets + 'standard_fonts/',
    wasmUrl: assets + 'wasm/',
    iccUrl: assets + 'iccs/',
  });
  const tasks = new Set();
  let revision = 0;
  let pdf;
  try {
    pdf = await loading.promise;
  } catch (error) {
    await loading.destroy();
    worker.destroy();
    port.terminate();
    throw error;
  }

  function cancel() {
    revision += 1;
    for (const task of tasks) task.cancel();
    tasks.clear();
  }

  // 同幅共用比例和画布预算。先完整画好两页，任一页失败都不替换现有正文。
  async function prepare(numbers, zoom, available) {
    cancel();
    const request = revision;
    try {
      const pages = await Promise.all(numbers.map((n) => pdf.getPage(n)));
      if (request !== revision) return;
      const sizes = pages.map((page) => page.getViewport({ scale: 1 }));
      const width = sizes.reduce((total, size) => total + size.width, 0);
      const height = Math.max(...sizes.map((size) => size.height));
      const fit = available.width / width;
      const scale =
        zoom === 'page'
          ? Math.min(fit, available.height / height)
          : zoom === 'width'
            ? fit
            : (Number(zoom) / 100) * (96 / 72);
      const rendered = await Promise.all(pages.map((page) => draw(page, scale, pages.length)));
      if (request !== revision) return;
      tasks.clear();
      return { rendered, percent: scale * 75 };
    } catch (error) {
      if (request !== revision) return;
      cancel();
      throw error;
    }
  }

  async function draw(page, cssScale, count) {
    const pageNumber = page.pageNumber;
    const viewport = page.getViewport({ scale: cssScale });
    // Bound the backing store independently of CSS zoom for large-format pages.
    const scale = Math.min(
      devicePixelRatio,
      2,
      8192 / Math.max(viewport.width, viewport.height),
      Math.sqrt(16_777_216 / (count * viewport.width * viewport.height)),
    );
    const surface = document.createElement('div');
    surface.className = 'pdf-page';
    surface.dataset.page = pageNumber;
    surface.setAttribute('role', 'group');
    surface.setAttribute('aria-label', '第 ' + pageNumber + ' 页');
    surface.style.width = viewport.width + 'px';
    surface.style.height = viewport.height + 'px';
    surface.style.setProperty('--scale-factor', viewport.scale);
    surface.style.setProperty('--user-unit', viewport.userUnit);
    surface.style.setProperty('--total-scale-factor', viewport.scale * viewport.userUnit);

    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.width = Math.ceil(viewport.width * scale);
    canvas.height = Math.ceil(viewport.height * scale);
    const textContainer = document.createElement('div');
    textContainer.className = 'textLayer';
    surface.append(canvas, textContainer);
    const task = page.render({ canvas, viewport, transform: [scale, 0, 0, scale, 0, 0] });
    const lines = body.ocrPages?.[pageNumber];
    const layer = lines
      ? null
      : new TextLayer({
          textContentSource: page.streamTextContent(),
          container: textContainer,
          viewport,
        });
    tasks.add(task);
    if (layer) tasks.add(layer);
    if (lines) {
      // Measure on a separate canvas so PDF.js retains its drawing state.
      const metrics = document.createElement('canvas').getContext('2d');
      for (const line of lines) {
        const span = document.createElement('span');
        const height = line.h * viewport.height;
        const width = line.w * viewport.width;
        metrics.font = height + 'px sans-serif';
        const advance = metrics.measureText(line.text).width;
        if (!advance) continue;
        span.textContent = line.text;
        Object.assign(span.style, {
          left: line.x * 100 + '%',
          top: line.y * 100 + '%',
          font: metrics.font,
          lineHeight: '1',
          transform: 'scaleX(' + width / advance + ')',
        });
        textContainer.append(span, document.createTextNode('\n'));
      }
    }
    await Promise.all([task.promise, layer?.render()]);
    // 字层中的 br 没有长度。用提取时保留的换行确认末尾数字独占一行。
    const footer = body.pages[pageNumber - 1]?.trimEnd().match(/\n[^\S\n]*(\d{1,5})$/u)?.[1];
    if (footer) surface.dataset.footer = footer;
    let recognition;
    if (lines) recognition = lines.length ? '本机识别文字' : '本页未识别到文字';
    else if (!body.pages[pageNumber - 1]?.trim()) {
      recognition = body.ocrUnavailable
        ? '文字识别暂时失败，请重新打开重试'
        : '本页为扫描图像，文字识别需要 macOS';
    }
    return { surface, recognition };
  }

  /** 释放该文档的页面渲染和 worker。 */
  async function close() {
    cancel();
    try {
      await loading.destroy();
    } finally {
      worker.destroy();
      port.terminate();
    }
  }

  return { pageCount: pdf.numPages, prepare, cancel, close };
}
