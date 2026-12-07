import { getDocument, PDFWorker, TextLayer } from './pdfjs/pdf.mjs';

/** 创建按页读取的 PDF 阅读器，画布保留原版面，独立文字层支持圈选。 */
export async function openPdf(bytes, container) {
  const port = new Worker(new URL('./pdfjs/pdf.worker.mjs', import.meta.url), { type: 'module' });
  const worker = new PDFWorker({ port });
  const assets = new URL('./pdfjs/', import.meta.url).href;
  const loading = getDocument({
    data: new Uint8Array(bytes),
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
  async function show(pageNumber) {
    const request = ++revision;
    renderTask?.cancel();
    textLayer?.cancel();
    const page = await pdf.getPage(pageNumber);
    if (request !== revision) return;
    const original = page.getViewport({ scale: 1 });
    const width = Math.max(200, Math.min(container.clientWidth, 940));
    const viewport = page.getViewport({ scale: width / original.width });
    const scale = Math.min(devicePixelRatio, 2);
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
    const layer = new TextLayer({ textContentSource: page.streamTextContent(), container: textContainer, viewport });
    renderTask = task;
    textLayer = layer;
    try {
      await Promise.all([task.promise, layer.render()]);
    } catch (error) {
      if (request === revision) throw error;
      return;
    }
    if (request === revision) container.replaceChildren(surface);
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
