import { bitmapType } from './bitmap.ts';
import { posix } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { crc32 } from 'node:zlib';
import { SaxesParser } from 'saxes';
import { openPromise, type Entry, type ZipFile } from 'yauzl';

const MiB = 1024 * 1024;
class BookError extends Error {}
const damaged = 'EPUB 无法读取，请检查文件是否完整。';
const tooLarge = 'EPUB 内容过大或结构过于复杂，无法导入。';
const encrypted = '暂不支持加密 EPUB，请选择未加密的电子书。';

// Resolve references against ZIP names only. No archive path reaches the filesystem or a URL loader.
function resolveEntry(base: string, href: string) {
  const path = decodeURIComponent(href.split(/[?#]/u, 1)[0]);
  if (!path || /^(?:\/|[a-z][\w+.-]*:)|[\\\0]/iu.test(path)) return;
  const name = posix.join(posix.dirname(base), path);
  if (name !== '..' && !name.startsWith('../')) return name;
}

async function archive(zip: ZipFile) {
  if (zip.entryCount > 10000) throw new BookError(tooLarge);
  const entries = new Map<string, Entry>();
  for await (const entry of zip.eachEntry()) {
    if (entry.isEncrypted() || entry.fileName === 'META-INF/encryption.xml') throw new BookError(encrypted);
    if (entries.has(entry.fileName)) throw new BookError(damaged);
    entries.set(entry.fileName, entry);
  }
  let remaining = 64 * MiB;
  async function read(name: string, limit: number) {
    const entry = entries.get(name);
    if (!entry) throw new BookError('EPUB 缺少必要文件或章节。');
    remaining -= entry.uncompressedSize;
    if (remaining < 0 || entry.uncompressedSize > limit) throw new BookError(tooLarge);
    // yauzl validates the actual decompressed length before the stream reaches the consumer.
    const bytes = await buffer(await zip.openReadStreamPromise(entry));
    if (crc32(bytes) !== entry.crc32) throw new BookError(damaged);
    return bytes;
  }
  return {
    has: (name: string) => entries.has(name),
    read,
    async xml(name: string) {
      const bytes = await read(name, 8 * MiB);
      const bom = bytes.readUInt16BE(0);
      const encoding = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : 'utf-8';
      return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    },
  };
}

type Archive = Awaited<ReturnType<typeof archive>>;
type Handlers = {
  open(name: string, attrs: Record<string, string>, parent?: string): void;
  close?(name: string): void;
  text?(value: string): void;
};

function parse(xml: string, handlers: Handlers) {
  const parser = new SaxesParser({ xmlns: false });
  const stack: string[] = [];
  // XHTML documents may declare the standard DTD. Never load it or expand user entities.
  Object.assign(parser.ENTITIES, { nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©' });
  parser.on('opentag', (tag) => {
    const name = tag.name.slice(tag.name.lastIndexOf(':') + 1).toLowerCase();
    if (stack.length >= 128) throw new BookError(tooLarge);
    handlers.open(name, tag.attributes, stack.at(-1));
    stack.push(name);
  });
  parser.on('closetag', () => handlers.close?.(stack.pop() ?? ''));
  if (handlers.text) {
    parser.on('text', handlers.text);
    parser.on('cdata', handlers.text);
  }
  parser.write(xml).close();
}

const visible = (value: string) => value.replace(/[\u200b-\u200d\ufeff]{4,}|[\u200b\ufeff]/gu, '');
const clean = (value: string) => visible(value).replace(/\s+/gu, ' ').trim();

async function readPackage(files: Archive) {
  if ((await files.read('mimetype', 128)).toString().trim() !== 'application/epub+zip')
    throw new BookError(damaged);
  let path: string | undefined;
  parse(await files.xml('META-INF/container.xml'), {
    open(name, attrs, parent) {
      if (name === 'rootfile' && parent === 'rootfiles' && !path)
        path = resolveEntry('', attrs['full-path'] ?? '');
    },
  });
  if (!path) throw new BookError(damaged);
  const packagePath = path;
  const manifest = new Map<string, string>();
  const spine: string[] = [];
  let coverImage: string | undefined;
  let coverId: string | undefined;
  let coverPage: string | undefined;
  let namedCover: string | undefined;
  const metadata = { title: '', creator: '' };
  let field: keyof typeof metadata | undefined;
  parse(await files.xml(path), {
    open(name, attrs, parent) {
      if (parent === 'metadata' && (name === 'title' || name === 'creator') && !metadata[name]) field = name;
      if (parent === 'metadata' && name === 'meta' && attrs.name?.toLowerCase() === 'cover')
        coverId ??= attrs.content?.trim();
      if (parent === 'guide' && name === 'reference' && attrs.type === 'cover') coverPage ??= attrs.href;
      if (parent === 'manifest' && name === 'item' && attrs.id && attrs.href) {
        if (manifest.has(attrs.id)) throw new BookError(damaged);
        manifest.set(attrs.id, attrs.href);
        if (attrs.properties?.split(/\s+/u).includes('cover-image')) coverImage ??= attrs.href;
        if (
          /^cover(?:[-_]?image)?$/iu.test(attrs.id) ||
          /(?:^|\/)cover\.(?:jpe?g|png|gif|webp)$/iu.test(attrs.href)
        )
          namedCover ??= attrs.href;
      }
      if (parent === 'spine' && name === 'itemref') {
        if (spine.length >= 2000) throw new BookError(tooLarge);
        spine.push(attrs.idref);
      }
    },
    text(value) {
      if (field) metadata[field] += value;
    },
    close(name) {
      if (name === field) field = undefined;
    },
  });
  if (!spine.length) throw new BookError('EPUB 缺少阅读顺序。');
  const chapters = spine.map((id) => {
    const href = manifest.get(id);
    const name = href && resolveEntry(packagePath, href);
    if (!name || !files.has(name)) throw new BookError('EPUB 章节路径无效或文件缺失。');
    return name;
  });
  return {
    title: clean(metadata.title).slice(0, 512),
    byline: clean(metadata.creator).slice(0, 512),
    chapters,
    // Resolve optional references only when the shelf asks. A bad cover must not block import.
    coverPath() {
      const href = coverImage || (coverId && manifest.get(coverId)) || coverPage || namedCover;
      if (href) return resolveEntry(packagePath, href);
      if (/^cover\.x?html?$/iu.test(posix.basename(chapters[0]))) return chapters[0];
    },
  };
}

const ignored = new Set(['script', 'style', 'iframe', 'object', 'embed', 'form', 'template', 'noscript']);
const breaks = new Set([
  'p',
  'div',
  'li',
  'blockquote',
  'section',
  'article',
  'pre',
  'tr',
  'figure',
  'figcaption',
  'dt',
  'dd',
  'h5',
  'h6',
]);
const heading = /^h[1-4]$/u;
type CodeLayout = { continued: boolean; gaps: { at: number; space: string }[] };
type Paragraph = { text: string; heading: boolean; code?: CodeLayout } | { image: string; alt: string };

// Preserve the original UTF-16 offsets used by search and saved selections. Only
// whitespace lost when folding a paragraph needs a separate representation.
function codeLayout(raw: string, continued: boolean): CodeLayout {
  const gaps: CodeLayout['gaps'] = [];
  let removed = 0;
  for (const match of visible(raw).trimEnd().matchAll(/\s+/gu)) {
    const at = match.index - removed;
    const space = match[0].replace(/[^\t\n ]/gu, ' ');
    if (!at || space !== ' ') gaps.push({ at, space });
    removed += space.length - (at ? 1 : 0);
    if (gaps.length > 50000) throw new BookError(tooLarge);
  }
  return { continued, gaps };
}

function readChapter(xml: string, path: string) {
  const parts: Paragraph[] = [];
  let body = false;
  let hidden = 0;
  let inTitle = false;
  let inHeading = false;
  let title = '';
  let pending = '';
  let pre = false;
  let continued = false;
  let blankLines = 0;
  function flush(lineBreak = false) {
    const text = clean(pending);
    if (pre && lineBreak && !text) {
      blankLines++;
      pending = '';
      return;
    }
    if (text) {
      const part: Paragraph = { text, heading: inHeading };
      if (pre) {
        part.code = codeLayout('\n'.repeat(blankLines) + pending, continued);
        continued = true;
      }
      parts.push(part);
    }
    blankLines = 0;
    pending = '';
  }
  parse(xml, {
    open(name, attrs, parent) {
      if (hidden || ignored.has(name) || Object.hasOwn(attrs, 'hidden') || attrs['aria-hidden'] === 'true') {
        hidden++;
        return;
      }
      if (name === 'title' && parent === 'head') inTitle = true;
      if (name === 'body') body = true;
      if (!body) return;
      if (parts.length >= 50000) throw new BookError(tooLarge);
      if (breaks.has(name) || heading.test(name) || name === 'br') flush(name === 'br');
      if (name === 'pre') {
        pre = true;
        continued = false;
      }
      if (heading.test(name)) inHeading = true;
      if (name === 'td' || name === 'th') pending += ' ';
      if (name === 'img' || name === 'image') {
        const src = attrs.src || attrs.href || attrs['xlink:href'];
        const image = src && resolveEntry(path, src);
        if (image && /\.(?:jpe?g|png|gif|webp)$/iu.test(image)) {
          flush();
          parts.push({ image, alt: clean(attrs.alt ?? '').slice(0, 256) });
          continued = false;
        }
      }
    },
    text(value) {
      if (hidden) return;
      if (inTitle) title += value;
      if (body) pending += value;
    },
    close(name) {
      if (hidden) {
        hidden--;
        return;
      }
      if (name === 'title') inTitle = false;
      if (body && (breaks.has(name) || heading.test(name) || name === 'body')) flush();
      if (name === 'pre') pre = false;
      if (heading.test(name)) inHeading = false;
      if (name === 'body') body = false;
    },
  });
  return { title: clean(title).slice(0, 128), parts };
}

type Block =
  | { end: number; heading: boolean; label?: string; code?: CodeLayout }
  | { image: number; alt: string; label?: string };

async function extract(files: Archive) {
  const { title, byline, chapters } = await readPackage(files);
  const blocks: Block[] = [];
  const images: string[] = [];
  const imageIds = new Map<string, number>();
  let remainingGaps = 100000;
  let text = '';
  for (const path of chapters) {
    const chapter = readChapter(await files.xml(path), path);
    const start = blocks.length;
    for (const part of chapter.parts) {
      if (blocks.length >= 100000) throw new BookError(tooLarge);
      if ('image' in part) {
        if (!files.has(part.image)) continue;
        let image = imageIds.get(part.image);
        if (image === undefined) {
          const bytes = await files.read(part.image, 8 * MiB);
          const type = posix.extname(part.image).slice(1).toLowerCase().replace(/^jpg$/u, 'jpeg');
          image = images.length;
          images.push('data:image/' + type + ';base64,' + bytes.toString('base64'));
          imageIds.set(part.image, image);
        }
        blocks.push({ image, alt: part.alt });
      } else {
        remainingGaps -= part.code?.gaps.length ?? 0;
        if (remainingGaps < 0) throw new BookError(tooLarge);
        text += (text ? '\n\n' : '') + part.text;
        const isHeading = part.heading || (blocks.length === start && part.text === chapter.title);
        blocks.push({
          end: text.length,
          heading: isHeading,
          ...(part.code && { code: part.code }),
          ...(isHeading && { label: part.text.slice(0, 128) }),
        });
      }
    }
    const first = blocks[start];
    if (first && !first.label && !blocks.slice(start).some((block) => block.label)) {
      const opening = chapter.parts.find((part) => 'text' in part);
      first.label = chapter.title || opening?.text.slice(0, 60) || '插图';
    }
  }
  if (!text) throw new BookError('EPUB 没有可阅读的文字正文。');
  return { title, byline, body: { text, blocks, images } };
}

async function withArchive<T>(path: string, operation: (files: Archive) => Promise<T>) {
  try {
    const zip = await openPromise(path, { autoClose: false, strictFileNames: true });
    try {
      return await operation(await archive(zip));
    } finally {
      zip.close();
    }
  } catch (error) {
    if (error instanceof BookError) throw error;
    throw new BookError(damaged, { cause: error });
  }
}

export function readEpub(path: string) {
  return withArchive(path, extract);
}

export function readEpubCover(path: string) {
  return withArchive(path, async (files) => {
    const book = await readPackage(files);
    let image = book.coverPath();
    if (!image || !files.has(image)) return null;
    // Some books point to an XHTML page or an SVG wrapper. Never send that markup to the window.
    if (/\.(?:x?html?|svg)$/iu.test(image)) {
      const page = image;
      image = undefined;
      parse(await files.xml(page), {
        open(name, attrs) {
          if (image || (name !== 'img' && name !== 'image')) return;
          const ref = attrs.src || attrs.href || attrs['xlink:href'];
          const target = ref && resolveEntry(page, ref);
          if (target && files.has(target)) image = target;
        },
      });
    }
    if (!image) return null;
    const bytes = await files.read(image, 8 * MiB);
    const type = bitmapType(bytes);
    return type ? 'data:image/' + type + ';base64,' + bytes.toString('base64') : null;
  });
}
