// 表格独占所在栏内的滚动区。右侧溢出的单元格可能在下一栏的坐标内，
// 用外层表格判断所属页，选区和引用仍按单元格原文定位。
export function spreadTable(target) {
  const node = target.startContainer ?? target;
  const element = node.nodeType === 1 ? node : node.parentElement;
  return element?.closest('.spread-flow table:not(table table)');
}

// 0 表示扉页。正文按 UTF-16 计数，插图单独占一位，仅用于视图定位，不参与选区和引用。
export function indexSpread(body) {
  const runs = [];
  const byNode = new Map();
  let length = 0;
  const doc = body.ownerDocument;
  const { NodeFilter } = doc.defaultView;
  const range = doc.createRange();
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const image = node.nodeName === 'IMG' && !node.hidden;
    if (!image && (node.nodeType !== 3 || !node.length)) continue;
    const start = length + 1;
    length += image ? 1 : node.length;
    // Markdown 块间换行、EPUB 段首分隔符和 TXT 末尾空行保留偏移。
    // 折叠的空白不一定有可绘制的矩形，查找时以首尾有效字符为界。
    const content = image ? null : node.data;
    const first = image ? start : start + content.length - content.trimStart().length;
    const last = image ? start : start + content.trimEnd().length - 1;
    if (last < first) continue;
    const run = { node, start, first, last, image };
    byNode.set(node, run);
    runs.push(run);
  }

  function rect(run, offset) {
    const table = spreadTable(run.node);
    if (table) return table.getBoundingClientRect();
    if (run.image) return run.node.getBoundingClientRect();
    range.setStart(run.node, offset - run.start);
    range.setEnd(run.node, offset - run.start + 1);
    return range.getClientRects()[0];
  }

  function lowerBound(lo, hi, accept) {
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (accept(mid)) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  // 只有翻到的新一幅需要量栏首。长书不逐页枚举 Range，也不按屏拆分或改写原文。
  function firstWhere(accept) {
    if (!runs.length) return 0;
    const index = lowerBound(0, runs.length - 1, (i) => accept(rect(runs[i], runs[i].last)));
    const run = runs[index];
    return lowerBound(run.first, run.last, (at) => accept(rect(run, at)));
  }
  // 端点留在文字节点，不把插图占的排版位置写入个人摘录。
  function textBoundary(accept, tail) {
    let i = lowerBound(0, runs.length, (i) => accept(rect(runs[i], runs[i].last)));
    const run = runs[i];
    if (run && !run.image) {
      const offset = lowerBound(run.first, run.last, (at) => accept(rect(run, at)));
      if (!tail || offset !== run.first) return { node: run.node, offset: offset - run.start };
    }
    if (tail) i--;
    while (runs[i]?.image) i += tail ? -1 : 1;
    const text = runs[i];
    if (text) return { node: text.node, offset: (tail ? text.last + 1 : text.first) - text.start };
  }
  function locate(offset) {
    if (!runs.length || offset <= 0) return null;
    const run = runs[lowerBound(0, runs.length - 1, (i) => runs[i].last >= offset)];
    return rect(run, Math.max(run.first, Math.min(run.last, offset)));
  }
  function offsetOf(target) {
    const node = target.startContainer ?? target;
    const run = byNode.get(node);
    if (run) return Math.max(run.first, Math.min(run.last, run.start + (target.startOffset || 0)));
    const child = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    // 范围可以从块间的空白节点起始，继续在同一块内寻找第一个可见字符或图片。
    const first = node.childNodes[target.startOffset ?? 0];
    if (!first) return null;
    if (byNode.has(first)) return byNode.get(first).first;
    child.currentNode = first;
    while (child.nextNode()) {
      const inside = byNode.get(child.currentNode);
      if (inside) return inside.first;
    }
    return null;
  }

  const openingImage = runs[0]?.image ? runs[0].node : null;
  return { length, firstWhere, textBoundary, locate, offsetOf, openingImage };
}

export function spreadMetrics(available, size, preferDouble) {
  const gap = available < 580 ? 0 : Math.min(86, Math.max(38, available * 0.052));
  const room = Math.max(2, available - 2 * gap);
  const wide = room >= Math.max(734, size * 38);
  const columns = wide && preferDouble ? 2 : 1;
  const width = Math.floor(Math.min(room, columns === 2 ? 1390 : 794) / 2) * 2;
  const step = width / columns;
  const pad = Math.round(Math.min(70, Math.max(12, step * (columns === 2 ? 0.098 : 0.092))));
  return { wide, columns, width, step, pad };
}

export function spreadStart(target, total, columns) {
  return Math.floor(Math.min(total - 1, Math.max(0, target)) / columns) * columns;
}
