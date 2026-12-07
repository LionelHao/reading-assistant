import { getDocument, PDFWorker, TextLayer } from './pdfjs/pdf.mjs';

/** 创建按页读取的 PDF 阅读器，画布保留原版面，独立文字层支持圈选。 */
export async function openPdf(id, container, body) {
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
  let renderTask;
  let textLayer;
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

  /** 取消此前的渲染，只将最新页提交到视图。 */
  async function show(pageNumber, zoom, available) {
    const request = ++revision;
    renderTask?.cancel();
    textLayer?.cancel();
    const page = await pdf.getPage(pageNumber);
    if (request !== revision) return;
    const original = page.getViewport({ scale: 1 });
    const fitWidth = available.width / original.width;
    const cssScale = zoom === 'page' ? Math.min(fitWidth, available.height / original.height) :
      zoom === 'width' ? fitWidth : Number(zoom) / 100 * (96 / 72);
    const viewport = page.getViewport({ scale: cssScale });
    // Bound the backing store independently of CSS zoom for large-format pages.
    const scale = Math.min(devicePixelRatio, 2, 8192 / Math.max(viewport.width, viewport.height),
      Math.sqrt(16_777_216 / (viewport.width * viewport.height)));
    const surface = document.createElement('div');
    surface.className = 'pdf-page';
    surface.dataset.page = pageNumber;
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
    const layer = lines ? null : new TextLayer({
      textContentSource: page.streamTextContent(), container: textContainer, viewport,
    });
    renderTask = task;
    textLayer = layer;
    try {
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
          Object.assign(span.style, { left: line.x * 100 + '%', top: line.y * 100 + '%',
            font: metrics.font, lineHeight: '1', transform: 'scaleX(' + width / advance + ')' });
          textContainer.append(span, document.createTextNode('\n'));
        }
      }
      await Promise.all([task.promise, layer?.render()]);
    } catch (error) {
      if (request === revision) throw error;
      return;
    }
    if (request !== revision) return;
    container.replaceChildren(surface);
    let recognition;
    if (lines) recognition = lines.length ? '本机识别文字' : '本页未识别到文字';
    else if (!body.pages[pageNumber - 1]?.trim()) {
      recognition = body.ocrUnavailable ? '文字识别暂时失败，请重新打开重试' : '本页为扫描图像，文字识别需要 macOS';
    }
    return { recognition, percent: cssScale * 75 };
  }

  /** 释放该文档的页面渲染和 worker。 */
  async function close() {
    revision += 1;
    renderTask?.cancel();
    textLayer?.cancel();
    try {
      await loading.destroy();
    } finally {
      worker.destroy();
      port.terminate();
    }
  }

  return { pageCount: pdf.numPages, show, close };
}
