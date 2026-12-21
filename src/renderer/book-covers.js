import covers from './assets/covers/covers.json' with { type: 'json' };

const { templates, typography, safeTitleWidth } = covers;
const svgNS = 'http://www.w3.org/2000/svg';
const segmenter = new Intl.Segmenter('zh-Hans', { granularity: 'grapheme' });
const context = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1).getContext('2d') : null;

function seed(id) {
  let hash = 0;
  for (const char of id) hash = (Math.imul(31, hash) + char.codePointAt(0)) >>> 0;
  return hash % templates.length;
}

// Allocate against the whole shelf. Preserve live assignments even when a cloud update
// inserts an older document. Import time and ID give a stable replay order on startup.
export function assignCovers(items, previous = new Map()) {
  const assigned = new Map();
  const uses = templates.map(() => 0);
  const additions = [];
  for (const item of items) {
    const index = previous.get(item.id);
    if (index === undefined) additions.push(item);
    else {
      assigned.set(item.id, index);
      uses[index]++;
    }
  }
  additions.sort(
    (a, b) =>
      String(a.importedAt ?? '').localeCompare(String(b.importedAt ?? '')) || a.id.localeCompare(b.id),
  );
  for (const { id } of additions) {
    const min = Math.min(...uses);
    let index = seed(id);
    while (uses[index] > min) index = (index + 1) % templates.length;
    assigned.set(id, index);
    uses[index]++;
  }
  return assigned;
}

function glyphs(text, weight) {
  if (context) context.font = `${weight} 100px ${typography.title.family}`;
  const chars = [];
  for (const { segment } of segmenter.segment(
    String(text ?? '')
      .trim()
      .replace(/\s+/gu, ' '),
  )) {
    chars.push({ segment, em: context ? context.measureText(segment).width / 100 : 1 });
    // Very long filenames need only a prefix for two lines. Never split a grapheme.
    if (chars.length === 96) break;
  }
  return chars;
}

function width(chars, size, tracking) {
  return chars.reduce((sum, c) => sum + c.em * size + tracking, 0);
}

function join(chars) {
  return chars.map((c) => c.segment).join('');
}

function fit(chars, size, tracking, limit) {
  let used = 0;
  for (let i = 0; i < chars.length; i++) {
    used += chars[i].em * size + tracking;
    if (used > limit) return i;
  }
  return chars.length;
}

function truncate(chars, size, tracking) {
  if (width(chars, size, tracking) <= safeTitleWidth) return join(chars);
  const end = fit(chars, size, tracking, safeTitleWidth - size - tracking);
  return join(chars.slice(0, end)) + '…';
}

function titleLines(text) {
  const {
    weight,
    tracking,
    size: [min, max],
  } = typography.title;
  const chars = glyphs(text, weight);
  for (let size = max; size >= 21; size--) {
    if (width(chars, size, tracking) <= safeTitleWidth) return { lines: [join(chars)], size };
  }
  // Balance the two lines and keep closing punctuation off the beginning of line two.
  let fallback;
  for (let size = 21; size >= min; size--) {
    const total = width(chars, size, tracking);
    if (total > safeTitleWidth * 2) continue;
    let split = 0;
    let best = Infinity;
    let left = 0;
    for (let i = 1; i < chars.length; i++) {
      left += chars[i - 1].em * size + tracking;
      if (left > safeTitleWidth) break;
      if (total - left > safeTitleWidth || /^[，。！？、）》：；…\s]/u.test(chars[i].segment)) continue;
      const insideWord = /[a-zA-Z0-9]/.test(chars[i - 1].segment) && /[a-zA-Z0-9]/.test(chars[i].segment);
      const cost = Math.abs(2 * left - total) + (insideWord ? safeTitleWidth : 0);
      if (cost <= best) {
        best = cost;
        split = i;
      }
    }
    if (!split) continue;
    const layout = { lines: [join(chars.slice(0, split)), join(chars.slice(split))], size };
    if (best < safeTitleWidth) return layout;
    fallback ??= layout;
  }
  if (fallback) return fallback;
  const end = fit(chars, min, tracking, safeTitleWidth);
  return { lines: [join(chars.slice(0, end)), truncate(chars.slice(end), min, tracking)], size: min };
}

export function createBookCover(item, index) {
  const { paper, foreground, file } = templates[index];
  const cover = document.createElement('span');
  cover.className = 'book-cover';
  if (item.kind === 'web') cover.classList.add('web-cover');
  cover.style.backgroundColor = paper;
  cover.style.backgroundImage = `url("./assets/covers/${file}")`;
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', covers.viewBox.join(' '));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', foreground);
  const { title, author } = typography;
  svg.setAttribute('font-family', title.family);
  function addLine(text, y, size, tracking, weight) {
    const node = document.createElementNS(svgNS, 'text');
    node.textContent = text;
    node.setAttribute('text-anchor', 'middle');
    node.setAttribute('x', title.centerX);
    node.setAttribute('y', y);
    node.setAttribute('font-size', size);
    node.setAttribute('letter-spacing', tracking);
    node.setAttribute('font-weight', weight);
    svg.append(node);
  }
  const { lines, size } = titleLines(item.title);
  const two = lines.length === 2;
  cover.classList.toggle('two-lines', two);
  lines.forEach((s, i) =>
    addLine(s, two ? title.twoLines[i] : title.baseline, size, title.tracking, title.weight),
  );
  if (item.byline) {
    const name = truncate(glyphs(item.byline, 400), author.size, author.tracking);
    addLine(name, author.baseline[Number(two)], author.size, author.tracking, 400);
  }
  cover.append(svg);
  return cover;
}

// Keep the entire banner legible. Only the blurred background extends beyond the frame.
function webThumbnail(image) {
  const canvas = document.createElement('canvas');
  canvas.width = covers.viewBox[2] * 2;
  canvas.height = covers.viewBox[3] * 2;
  const { width, height } = canvas;
  const ctx = canvas.getContext('2d');
  const w = image.naturalWidth;
  const h = image.naturalHeight;
  if (w < 100 || h < 60 || Math.max(w / h, h / w) > 12) return null;
  function draw(scale) {
    const x = Math.round((width - w * scale) / 2);
    const y = Math.round((height - h * scale) / 2);
    ctx.drawImage(image, x, y, width - 2 * x, height - 2 * y);
  }
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  const blur = 48;
  const bleed = blur * 3;
  ctx.filter = `blur(${blur}px)`;
  draw(Math.max((width + 2 * bleed) / w, (height + 2 * bleed) / h));
  ctx.filter = 'none';
  draw(Math.min(width / w, height / h));
  return canvas.toDataURL('image/jpeg', 0.92);
}

async function decodeCover(source, web) {
  const image = document.createElement('img');
  image.alt = '';
  image.draggable = false;
  image.src = source;
  await image.decode();
  const scale = 640 / Math.max(image.naturalWidth, image.naturalHeight);
  if (web) {
    const thumbnail = webThumbnail(image);
    if (!thumbnail) return null;
    image.src = thumbnail;
    await image.decode();
  } else if (scale < 1) {
    // Retain a thumbnail, not the full-resolution EPUB bitmap, between shelf renders.
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    image.src = canvas.toDataURL('image/jpeg', 0.9);
    await image.decode();
  }
  return image;
}

function showCover(cover, image) {
  if (!image) return;
  cover.querySelector('svg').replaceWith(image);
  cover.style.backgroundImage = 'none';
  cover.style.backgroundColor = 'var(--surface)';
  cover.classList.remove('two-lines');
}

export function createFileCovers(read) {
  const cache = new Map();
  const queue = new Map();
  const loading = new Map();

  async function load(id, cover) {
    loading.set(id, cover);
    try {
      const source = await read(id);
      const web = cover.classList.contains('web-cover');
      const image = source ? await decodeCover(source, web) : null;
      // A clip can supply a missing web cover while the shelf remains open.
      if (!web || image) cache.set(id, image);
      if (cache.size > 48) cache.delete(cache.keys().next().value);
      const current = loading.get(id);
      if (current?.isConnected) showCover(current, image);
    } catch {
      // Keep the complete template on I/O or decode failure. Retry on the next shelf render.
    } finally {
      loading.delete(id);
      drain();
    }
  }

  function drain() {
    while (queue.size && loading.size < 2) {
      const [id, cover] = queue.entries().next().value;
      queue.delete(id);
      observer.unobserve(cover);
      if (cover.isConnected) void load(id, cover);
    }
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!target.isConnected) continue;
        const id = target.parentElement.dataset.book;
        if (!isIntersecting) {
          queue.delete(id);
          continue;
        }
        queue.set(id, target);
      }
      drain();
    },
    { rootMargin: '240px' },
  );

  return {
    reset() {
      observer.disconnect();
      queue.clear();
    },
    watch(cover) {
      const id = cover.parentElement.dataset.book;
      if (loading.has(id)) loading.set(id, cover);
      else if (cache.has(id)) showCover(cover, cache.get(id));
      else observer.observe(cover);
    },
  };
}
