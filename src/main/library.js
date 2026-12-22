import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { recognizePage } from './pdf-ocr.js';
import { importArticle, isWeChatVerificationUrl } from './web-import.js';
import { readWebCover, saveWebCover } from './infrastructure/web-cover.ts';
import { saveDesktopOriginal } from './infrastructure/desktop-originals.ts';
import { readEpub, readEpubCover } from './infrastructure/epub.ts';

const fileLimitMiB = { pdf: 512, txt: 64, epub: 128 };
const documentId = /^[a-f0-9]{64}$/;
const contentId = (kind, bytes) => createHash('sha256').update(kind).update('\0').update(bytes).digest('hex');
const missing = error => error.code === 'ENOENT';
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

/** 解码 TXT。BOM 优先识别，支持 UTF-8、GB18030 和带 BOM 的 UTF-16。 */
function decodeText(bytes) {
  const bom = bytes.subarray(0, 2).toString('hex');
  const encodings = bom === 'fffe' ? ['utf-16le'] : bom === 'feff' ? ['utf-16be'] : ['utf-8', 'gb18030'];
  for (const encoding of encodings) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      if (text.includes('\0') || !text.trim()) break;
      return { text, encoding };
    } catch {
      // 无法用当前编码解码时，尝试下一个明确支持的编码。
    }
  }
  throw new Error('无法识别 TXT 编码或文件为空。请使用 UTF-8 或 GB18030 文本。');
}

async function openPdf(path, maxImageSize = -1) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const assets = fileURLToPath(new URL('../../node_modules/pdfjs-dist/', import.meta.url));
  return getDocument({
    url: pathToFileURL(path).href, disableStream: true, disableAutoFetch: true, rangeChunkSize: 1024 * 1024,
    verbosity: 0, isEvalSupported: false, maxImageSize,
    wasmUrl: assets + 'wasm/', cMapUrl: assets + 'cmaps/', cMapPacked: true,
    standardFontDataUrl: assets + 'standard_fonts/', iccUrl: assets + 'iccs/',
  });
}

/** 只渲染首页，不调用正文读取和扫描页补识别。 */
async function readPdfCover(path) {
  const task = await openPdf(path, 32 * 1024 * 1024);
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const size = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 640 / Math.max(size.width, size.height) });
    const factory = pdf.canvasFactory;
    const surface = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
    try {
      const { canvas, context } = surface;
      await page.render({ canvas, viewport }).promise;
      // Leave a blank opener on the built-in cover, including off-white scanned paper.
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      let ink = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.min(data[i], data[i + 1], data[i + 2]) < 225) ink++;
      }
      if (ink < canvas.width * canvas.height * 0.001) return null;
      const bytes = await canvas.encode('jpeg', 88);
      return 'data:image/jpeg;base64,' + bytes.toString('base64');
    } finally {
      factory.destroy(surface);
    }
  } finally {
    await task.destroy();
  }
}

/** 验证 PDF 并按页保存文字层，原始文件仍用于重现页面版式。 */
async function readPdfText(path, onProgress, previous) {
  const task = await openPdf(path);
  try {
    const pdf = await task.promise;
    const pages = previous?.pages.slice() || [];
    const ocrPages = { ...previous?.ocrPages };
    let ocrUnavailable = false;
    for (let number = 1; number <= pdf.numPages; number += 1) {
      if (previous && (pages[number - 1]?.trim() || Object.hasOwn(ocrPages, number))) continue;
      const page = await pdf.getPage(number);
      try {
        if (!previous) {
          const { items } = await page.getTextContent();
          pages[number - 1] = items.map(item => (item.str || '') + (item.hasEOL ? '\n' : '')).join('');
        }
        if (!pages[number - 1].trim() && process.platform === 'darwin') {
          onProgress?.(number, pdf.numPages);
          try {
            const lines = await recognizePage(pdf, page);
            ocrPages[number] = lines;
            pages[number - 1] = lines.map(line => line.text).join('\n');
          } catch {
            // Leave this page eligible for retry while publishing all successful pages.
            ocrUnavailable = true;
          }
        }
      } finally {
        page.cleanup();
      }
    }
    return process.platform === 'darwin' ? { pages, ocrPages, ...(ocrUnavailable && { ocrUnavailable }) } : { pages };
  } catch (error) {
    if (error.name === 'PasswordException') throw new Error('该 PDF 需要密码。请先解锁后再导入。');
    if (error.name === 'InvalidPDFException') throw new Error('PDF 无法读取，文件可能已损坏。');
    throw error;
  } finally {
    await task.destroy();
  }
}

/** 管理本机书架。资料以内容版本去重，资料目录和阅读进度均原子发布。 */
export function createLibrary(root, { desktop } = {}) {
  const documents = join(root, 'documents');
  const preferencesPath = join(root, 'reading-state.json');
  let pendingSave = Promise.resolve();

  // Older versions enumerate only bare hashes and would try to publish unknown formats on startup.
  const epubDirectory = id => join(documents, 'epub-' + id);
  const isEpub = id => documentId.test(id) && existsSync(epubDirectory(id));

  /** 读取单个资料目录，阻止调用方通过 ID 指定其他路径。 */
  function directory(id) {
    if (typeof id !== 'string' || !documentId.test(id)) throw new Error('资料标识无效。');
    return isEpub(id) ? epubDirectory(id) : join(documents, id);
  }

  /** 读取已经保存的书架状态，首次运行时返回空状态。 */
  async function readingState() {
    try {
      return await readJson(preferencesPath);
    } catch (error) {
      if (missing(error)) return { active: null, locations: {}, starred: [] };
      throw error;
    }
  }

  /** 返回书架列表和阅读进度，不加载正文和原件。 */
  async function list() {
    await mkdir(documents, { recursive: true, mode: 0o700 });
    const ids = (await readdir(documents)).map(name => name.replace(/^epub-/, '')).filter(id => documentId.test(id));
    const stored = (await Promise.all(ids.map(id => readJson(join(directory(id), 'info.json')).catch(error => {
      if (!missing(error)) throw error;
      return null;
    })))).filter(Boolean);
    // 旧版本曾保存验证页。仅从书架隐藏这些条目，原有资料和本地数据保持可恢复。
    const items = stored.filter(item => !isWeChatVerificationUrl(item.finalUrl));
    items.sort((a, b) => b.importedAt.localeCompare(a.importedAt));
    const state = await readingState();
    const interrupted = stored.find(item => item.id === state.active && isWeChatVerificationUrl(item.finalUrl));
    return { items, ...state, starred: state.starred || [], weChatRetryUrl: interrupted?.source };
  }

  async function withDraft(operation) {
    await mkdir(documents, { recursive: true, mode: 0o700 });
    const draft = await mkdtemp(join(documents, '.import-'));
    try {
      return await operation(draft);
    } finally {
      await rm(draft, { recursive: true, force: true });
    }
  }

  /** 原件、正文和元数据就绪后，原子发布整个资料目录。 */
  async function publish(draft, id, kind, meta, content) {
    const target = kind === 'epub' ? epubDirectory(id) : directory(id);
    const metadata = { id, kind, ...meta, importedAt: new Date().toISOString() };
    await writeFile(join(draft, 'info.json'), JSON.stringify(metadata), { mode: 0o600 });
    await writeFile(join(draft, 'body.json'), JSON.stringify(content), { mode: 0o600 });
    return serialize(async () => {
      try {
        await rename(draft, target);
        return { item: metadata, duplicate: false };
      } catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
        return { item: await readJson(join(target, 'info.json')), duplicate: true };
      }
    });
  }

  /** 按最终来源和正文版本保存已经提取的全文。 */
  async function addArticle(article) {
    const { title, source, finalUrl, byline, importMethod, webCover, ...body } = article;
    const id = contentId('web', JSON.stringify([finalUrl, body.text || body.html]));
    const result = await withDraft(draft => publish(draft, id, 'web', { title, source, finalUrl, byline, importMethod }, body));
    if (webCover) {
      try {
        await addWebCover(id, webCover);
      } catch {
        // An optional local thumbnail must never turn a saved article into a failed import.
        console.warn('网页已保存，封面未能写入。');
      }
    }
    return result;
  }

  // Host-only. Never expose arbitrary image writes to the reader window.
  function addWebCover(id, bytes) {
    return serialize(async () => {
      const base = directory(id);
      const item = await readJson(join(base, 'info.json'));
      if (item.id !== id || item.kind !== 'web' || isEpub(id)) throw new Error('网页版本不匹配。');
      return saveWebCover(base, bytes);
    });
  }

  /** 调用网页导入，再保存提取结果。 */
  async function addWeb(url) {
    return addArticle(await importArticle(url));
  }

  /** 导入一份本地 TXT、PDF 或 EPUB，保留原始字节。 */
  async function addFile(path, onProgress, expectedId) {
    if (typeof path !== 'string') throw new Error('请选择要导入的文件。');
    const extension = extname(path).toLowerCase();
    const kind = extension.slice(1);
    if (!Object.hasOwn(fileLimitMiB, kind)) throw new Error('请选择 TXT、PDF 或 EPUB 文件。');
    const limit = fileLimitMiB[kind];
    function checkSize(bytes) {
      if (bytes > limit * 1024 * 1024) throw new Error(`${kind.toUpperCase()} 文件超过 ${limit} MiB，无法导入。`);
    }
    const result = await withDraft(async draft => {
      const originalPath = join(draft, 'original');
      const hash = createHash('sha256').update(kind).update('\0');
      const handle = await open(path, 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || !stat.size) throw new Error('请选择非空的有效文件。');
        checkSize(stat.size);
        let copied = 0;
        await pipeline(handle.createReadStream(), async function* (chunks) {
          for await (const chunk of chunks) {
            copied += chunk.length;
            checkSize(copied);
            hash.update(chunk);
            yield chunk;
          }
        }, createWriteStream(originalPath, { mode: 0o600 }));
      } finally {
        await handle.close();
      }
      const id = hash.digest('hex');
      if (expectedId && id !== expectedId) throw new Error('原件与预期的资料版本不符。');
      try {
        return { item: await readJson(join(directory(id), 'info.json')), duplicate: true };
      } catch (error) {
        if (!missing(error)) throw error;
      }
      const filename = basename(path);
      if (kind === 'epub') {
        const { title, byline, body } = await readEpub(originalPath);
        return publish(draft, id, kind, { title: title || filename.slice(0, -extension.length), filename, byline }, body);
      }
      const body = kind === 'pdf' ? await readPdfText(originalPath, onProgress) : decodeText(await readFile(originalPath));
      return publish(draft, id, kind, { title: filename.slice(0, -extension.length), filename,
        encoding: body.encoding, pageCount: body.pages?.length }, body);
    });
    if (desktop) {
      try {
        await saveDesktopOriginal(desktop, join(directory(result.item.id), 'original'), result.item);
      } catch {
        // An inaccessible Desktop must not turn a completed shelf import into a failure.
        return { ...result, desktopCopyFailed: true };
      }
    }
    return result;
  }

  const upgrading = new Map();
  const checkedLayout = new Set();

  async function upgradeScannedPages(base, previous, onProgress) {
    const body = await readPdfText(join(base, 'original'), onProgress, previous);
    return replaceBody(base, body);
  }

  function replaceBody(base, body) {
    return serialize(async () => {
      const temp = join(base, '.body-' + randomUUID());
      try {
        await writeFile(temp, JSON.stringify(body), { mode: 0o600 });
        await rename(temp, join(base, 'body.json'));
      } finally {
        await rm(temp, { force: true });
      }
      return body;
    });
  }

  // Older EPUBs contain the same indexed text but no information about preformatted
  // runs. Rebuild only when the user opens a book, never during a background scan.
  async function restoreCodeLayout(id, base, previous) {
    const path = join(base, 'original');
    const original = await open(path, 'r');
    try {
      const stat = await original.stat();
      if (!stat.isFile() || stat.size > fileLimitMiB.epub * 1024 ** 2) return previous;
      const hash = createHash('sha256').update('epub\0');
      for await (const chunk of original.createReadStream({ autoClose: false })) hash.update(chunk);
      if (hash.digest('hex') !== id) return previous;
    } finally {
      await original.close();
    }
    const { body } = await readEpub(path);
    if (body.text !== previous.text ||
        !isDeepStrictEqual(body.blocks.map(({ code, ...block }) => block), previous.blocks)) return previous;
    if (!body.blocks.some(block => block.code)) {
      checkedLayout.add(id);
      return previous;
    }
    return replaceBody(base, { ...previous, blocks: body.blocks });
  }

  /** 读取规范化正文，用于上下文和索引，避免同时加载 PDF 原件。 */
  async function text(id, onProgress) {
    const base = directory(id);
    const [item, body] = await Promise.all([
      readJson(join(base, 'info.json')), readJson(join(base, 'body.json')),
    ]);
    // Older mixed PDFs already have stable document IDs and native-page annotation offsets.
    if (item.kind === 'pdf' && process.platform === 'darwin' &&
        body.pages.some((page, i) => !page.trim() && !Object.hasOwn(body.ocrPages || {}, i + 1))) {
      let upgrade = upgrading.get(id);
      if (!upgrade) {
        upgrade = { listeners: new Set() };
        upgrading.set(id, upgrade);
        upgrade.result = upgradeScannedPages(base, body, (page, total) => {
          upgrade.progress = [page, total];
          for (const listener of upgrade.listeners) listener(page, total);
        }).finally(() => upgrading.delete(id));
      }
      if (onProgress) {
        upgrade.listeners.add(onProgress);
        if (upgrade.progress) onProgress(...upgrade.progress);
      }
      try {
        return { item, body: await upgrade.result };
      } catch (error) {
        if (missing(error)) throw error;
        return { item, body: { ...body, ocrUnavailable: true } };
      } finally {
        upgrade.listeners.delete(onProgress);
      }
    }
    return { item, body };
  }

  /** 读取资料内容及 PDF 原件。 */
  async function get(id, onProgress, { includePdfBytes = true } = {}) {
    const base = directory(id);
    const [{ item, body }, state] = await Promise.all([text(id, onProgress), readingState()]);
    if (item.kind === 'epub' && !checkedLayout.has(id) && !body.blocks.some(block => block.code)) {
      if (!upgrading.has(id)) {
        const result = restoreCodeLayout(id, base, body).catch(() => {
          console.warn('EPUB 代码排版暂时无法恢复，沿用原有正文。');
          return body;
        }).finally(() => upgrading.delete(id));
        upgrading.set(id, { result });
      }
      return { item, body: await upgrading.get(id).result, bytes: null, location: state.locations[id] };
    }
    const bytes = includePdfBytes && item.kind === 'pdf' ? await readFile(join(base, 'original')) : null;
    return { item, body, bytes, location: state.locations[id] };
  }

  /** 返回磁盘上保存的原始字节，供全文同步校验。 */
  async function original(id) {
    return readFile(join(directory(id), 'original'));
  }

  /** 串行更新阅读状态和书架操作，避免覆盖或恢复已删除资料的进度。 */
  function serialize(action) {
    const operation = pendingSave.then(action);
    pendingSave = operation.catch(() => {});
    return operation;
  }

  async function writeState(state) {
    const temp = join(root, `.reading-state-${randomUUID()}`);
    try {
      await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
      await rename(temp, preferencesPath);
    } finally {
      await rm(temp, { force: true });
    }
  }

  function saveLocation(id, location) {
    const base = directory(id);
    return serialize(async () => {
      let item;
      try {
        item = await readJson(join(base, 'info.json'));
      } catch (error) {
        if (missing(error)) return;
        throw error;
      }
      const state = await readingState();
      state.active = id;
      state.locations[id] = {
        page: Math.max(1, Math.min(100_000, Math.floor(Number(location?.page) || 1))),
        scroll: Math.max(0, Math.min(1_000_000_000, Number(location?.scroll) || 0)),
        progress: Math.max(0, Math.min(100, Math.round(Number(location?.progress) || 0))),
        selection: typeof location?.selection === 'string' ? location.selection.slice(0, 4000) : '',
        ...(['txt', 'epub', 'web'].includes(item.kind) && Number.isSafeInteger(location?.textPosition) &&
          location.textPosition >= 0 && location.textPosition <= 1_000_000_000 && { textPosition: location.textPosition }),
        ...(/^(page|width|25|50|75|100|125|150|200|300|400)$/.test(location?.pdfZoom) && {
          pdfZoom: location.pdfZoom, scrollLeft: Math.max(0, Math.min(1_000_000_000, Number(location.scrollLeft) || 0)),
        }),
        visitedAt: new Date().toISOString(),
      };
      await writeState(state);
    });
  }

  function setStarred(id, starred) {
    const base = directory(id);
    return serialize(async () => {
      await readJson(join(base, 'info.json'));
      const state = await readingState();
      const stars = new Set(state.starred || []);
      if (starred === true) stars.add(id);
      else stars.delete(id);
      state.starred = [...stars];
      await writeState(state);
    });
  }

  function remove(id, keepCloudCopy=false) {
    const base = directory(id);
    return serialize(async () => {
      const removed = join(documents, `.removed-${randomUUID()}`);
      const state = await readingState();
      try {
        await rename(base, removed);
      } catch (error) {
        if (!missing(error)) throw error;
        return;
      }
      delete state.locations[id];
      if(keepCloudCopy) state.localRemovals=[...new Set([...(state.localRemovals||[]),id])];
      else if(state.localRemovals) state.localRemovals=state.localRemovals.filter(key=>key!==id);
      state.starred = (state.starred || []).filter(star => star !== id);
      if (state.active === id) {
        state.active = Object.keys(state.locations).reverse().sort((a, b) =>
          (state.locations[b].visitedAt || '').localeCompare(state.locations[a].visitedAt || ''))[0] || null;
      }
      try {
        await writeState(state);
      } catch (error) {
        await rename(removed, base);
        throw error;
      }
      await rm(removed, { recursive: true });
    });
  }

  const info = id => readJson(join(directory(id), 'info.json'));
  async function cover(id) {
    const base = directory(id);
    const item = await readJson(join(base, 'info.json'));
    if (item.id !== id) throw new Error('资料版本不匹配。');
    const path = join(base, 'original');
    if (item.kind === 'web' && base !== epubDirectory(id)) return readWebCover(base);
    if (item.kind === 'epub' && base === epubDirectory(id)) return readEpubCover(path);
    if (item.kind === 'pdf' && base !== epubDirectory(id)) return readPdfCover(path);
    return null;
  }
  return { list, info, cover, isEpub, addWeb, addArticle, addWebCover, addFile, get, text, original, originalPath: id => join(directory(id), 'original'),
    bodyPath: id => join(directory(id), 'body.json'),
    saveLocation, setStarred, remove };
}
