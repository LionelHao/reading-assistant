import { bar, btn, tool, types, order, colors, esc, plain, first, near, ref, label, color } from './ui.js';
function graphLayout(notes, links, w, h) {
  const count = notes.length;
  if (!count) return [];
  if (count === 1) return [[w / 2, h / 2]];
  const rx = w / 2 - 35,
    ry = h / 2 - 35;
  const gap = Math.min(72, Math.sqrt((4 * rx * ry) / count));
  const angle = Math.PI * (3 - Math.sqrt(5));
  const nodes = notes.map((note, i) => ({
    i,
    type: note.type,
    near: new Set(),
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    fx: 0,
    fy: 0,
  }));
  const edges = [];
  for (const a of nodes) {
    for (const j of links(notes[a.i])) {
      const b = nodes[j];
      if (!Number.isInteger(j) || !b || a === b || a.near.has(b)) continue;
      a.near.add(b);
      b.near.add(a);
      edges.push({ a, b });
    }
  }
  for (const edge of edges) {
    const degree = Math.max(edge.a.near.size, edge.b.near.size);
    edge.pull = 0.19 / Math.sqrt(degree);
  }

  // Start each connected group around its busiest note. A golden-angle spiral
  // gives isolated notes their own space and keeps hub leaves off a single ring.
  const roots = nodes.slice().sort((a, b) => b.near.size - a.near.size || a.type - b.type || a.i - b.i);
  const seen = new Set();
  let group = 0;
  for (const root of roots) {
    if (seen.has(root)) continue;
    const radius = Math.sqrt(seen.size / count);
    const cx = radius * Math.cos(group * angle),
      cy = radius * Math.sin(group * angle);
    const queue = [root];
    seen.add(root);
    for (let k = 0; k < queue.length; k++) {
      const a = queue[k];
      const r = Math.sqrt(k / count);
      a.x = rx * (cx + r * Math.cos((k + group) * angle));
      a.y = ry * (cy + r * Math.sin((k + group) * angle));
      for (const b of a.near) {
        if (seen.has(b)) continue;
        seen.add(b);
        queue.push(b);
      }
    }
    group++;
  }

  // Springs gradually relax so dense groups still leave clickable gaps.
  const steps = Math.min(edges.length ? 104 : 36, Math.max(8, Math.floor(45000 / count)));
  for (let t = 0; t < steps; t++) {
    const heat = Math.min(1, Math.max(0, (steps - t - 14) / 32));
    const spacing = gap * (0.92 + 0.05 * heat);
    const square = spacing * spacing;
    for (const { a, b, pull } of edges) {
      const dx = b.x - a.x,
        dy = b.y - a.y;
      const distance = Math.sqrt(dx * dx + dy * dy);
      if (distance <= gap) continue;
      const force = heat * pull * (1 - gap / distance);
      a.fx += dx * force;
      a.fy += dy * force;
      b.fx -= dx * force;
      b.fy -= dy * force;
    }
    // Only nodes in the same or adjacent grid cells can be closer than spacing.
    const cells = new Map();
    for (let i = 0; i < count; i++) {
      const a = nodes[i];
      const col = Math.floor(a.x / spacing),
        row = Math.floor(a.y / spacing);
      for (let x = col - 1; x <= col + 1; x++)
        for (let y = row - 1; y <= row + 1; y++)
          for (const j of cells.get(x + ',' + y) || []) {
            const b = nodes[j];
            let dx = a.x - b.x,
              dy = a.y - b.y;
            if (dx * dx + dy * dy >= square) continue;
            if (!dx && !dy) {
              dx = Math.cos(i + j);
              dy = Math.sin(i + j);
            }
            const push = 0.35 * (spacing / Math.sqrt(dx * dx + dy * dy) - 1);
            a.fx += dx * push;
            a.fy += dy * push;
            b.fx -= dx * push;
            b.fy -= dy * push;
          }
      const key = col + ',' + row;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(i);
    }
    const cap = gap * (0.09 + 0.46 * heat);
    for (const a of nodes) {
      a.vx = Math.max(-cap, Math.min(cap, 0.52 * a.vx + a.fx));
      a.vy = Math.max(-cap, Math.min(cap, 0.52 * a.vy + a.fy));
      a.x = Math.max(-rx, Math.min(rx, a.x + a.vx));
      a.y = Math.max(-ry, Math.min(ry, a.y + a.vy));
      a.fx = a.fy = 0;
    }
  }
  return nodes.map((a) => [w / 2 + a.x, h / 2 + a.y]);
}
export function network(data, view, state) {
  const notes = data.rows,
    showFiles = state.showFiles;
  if (!notes.length)
    return (
      '<div class="work">' +
      bar('关系图谱') +
      '<p class="empty">知识库还没有笔记。保存一篇笔记后，就会在这里看到它。</p></div>'
    );
  const i = view.id,
    local = view.net === 'local';
  return (
    '<div class="net"><div class="work">' +
    bar(
      '关系图谱',
      btn('files', showFiles ? '隐藏附件' : '显示附件', 'link', 'outline') +
        btn('all', '全库', '', !local ? 'on' : '') +
        btn('local', '局部', '', local ? 'on' : '') +
        (local ? btn('depth', view.depth + ' 层', '', 'outline') : '') +
        tool('search', 'search', '快速查找'),
    ) +
    '<div class="graph" aria-label="笔记关系图"><div class="row zoom">' +
    tool('minus', 'minus', '缩小图谱') +
    tool('reset', 'target', '重置视图') +
    tool('plus', 'plus', '放大图谱') +
    '</div></div><div class="legend row">' +
    btn('filter:-1', '全部', '', view.filter < 0 ? 'on' : '') +
    order
      .map((k) =>
        btn(
          'filter:' + k,
          '<i class="dot" style="--node:var(--' + colors[k] + ')"></i>' + types[k],
          '',
          view.filter === k ? 'on' : '',
        ),
      )
      .join('') +
    '</div></div><aside class="rail"><p class="muted">聚焦笔记 · ' +
    types[notes[i].type] +
    '</p><h2>' +
    esc(notes[i].title) +
    '</h2><p>' +
    esc(plain(first(notes[i])).slice(0, 90)) +
    '</p><div class="row meta">' +
    btn('open:' + i, '打开笔记', 'book', 'main') +
    btn('local', '看局部', 'graph', 'outline') +
    '</div><p class="muted">' +
    notes[i].incoming.length +
    ' 条反链 · ' +
    notes[i].links.length +
    ' 条出链</p><p class="empty" style="padding:8px 0">点节点打开笔记，点下方条目聚焦。拖动画布，双指或滚轮缩放。</p>' +
    near(notes[i])
      .map((j) => ref(notes, j, 'focus'))
      .join('') +
    '</aside></div>'
  );
}
export const graphState = () => ({ showFiles: true, scale: 1, pan: [0, 0], lastKey: '' });

function bindPan(canvas, state, redraw) {
  const pointers = new Map();
  let frame;
  canvas.onpointerdown = (e) => {
    if (e.target.closest('button') || pointers.size >= 2) return;
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, e);
  };
  canvas.onpointerup =
    canvas.onpointercancel =
    canvas.onlostpointercapture =
      (e) => {
        pointers.delete(e.pointerId);
      };
  canvas.onpointermove = (e) => {
    const previous = pointers.get(e.pointerId);
    if (!previous) return;
    pointers.set(e.pointerId, e);
    const [x, y] = state.pan;
    if (pointers.size === 1) {
      state.pan = [x + e.clientX - previous.clientX, y + e.clientY - previous.clientY];
    } else {
      const other = [...pointers.values()].find((p) => p !== e);
      const distance = (p) => Math.max(1, Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY));
      const scale = Math.max(0.7, Math.min(4.5, (state.scale * distance(e)) / distance(previous)));
      const ratio = scale / state.scale;
      // Keep the point under the fingers stationary even for an off-centre pinch.
      const rect = canvas.getBoundingClientRect();
      const midX = (previous.clientX + other.clientX - rect.left - rect.right) / 2;
      const midY = (previous.clientY + other.clientY - rect.top - rect.bottom) / 2;
      state.pan = [
        x + (e.clientX - previous.clientX) / 2 + (midX - x) * (1 - ratio),
        y + (e.clientY - previous.clientY) / 2 + (midY - y) * (1 - ratio),
      ];
      state.scale = scale;
    }
    if (!frame)
      frame = canvas.ownerDocument.defaultView.requestAnimationFrame(() => {
        frame = null;
        if (canvas.isConnected) redraw();
      });
  };
}

export function draw(el, data, view, state) {
  const $ = (q) => el.querySelector(q);
  const notes = data.rows;
  const { showFiles, scale, pan } = state;
  if (!notes.length) return;
  const mini = $('.mini'),
    canvas = mini || $('.graph');
  if (!canvas || canvas.clientWidth <= 75 || canvas.clientHeight <= 75) return;
  const base = notes.length,
    files = !mini && showFiles ? data.attachments : [];
  const graph = [...notes.map((n) => ({ ...n, links: [...n.links] })), ...files];
  files.forEach((f, k) => {
    for (const j of f.incoming) graph[j].links.push(base + k);
  });
  const connected = (j) => [...new Set([...graph[j].links, ...graph[j].incoming])];
  const w = canvas.clientWidth,
    h = canvas.clientHeight,
    i = view.id,
    local = !!mini || view.net === 'local';
  let group = local ? [i, ...connected(i)] : graph.map((_, j) => j);
  if (local && !mini && view.depth === 2) group = [...new Set(group.flatMap((j) => [j, ...connected(j)]))];
  group = group.filter(
    (j) =>
      mini ||
      view.filter < 0 ||
      graph[j].type === view.filter ||
      (j >= base && graph[j].incoming.some((t) => notes[t].type === view.filter)),
  );
  if (mini) group = group.slice(0, 6);
  const key = [mini ? 'mini' : view.net, w, h, group.join('-')].join('/');
  if (key !== state.lastKey) {
    const map = new Map(group.map((j, k) => [j, k]));
    state.positions =
      local && group.length <= 10 && group[0] === i
        ? group.map((j, k) => {
            if (!k) return [w / 2, h / 2 - 8];
            const angle = (2 * Math.PI * (k - 1)) / Math.max(1, group.length - 1) - Math.PI / 2;
            return [
              w / 2 + Math.cos(angle) * (w / 2 - (mini ? 37 : 62)),
              h / 2 - 10 + Math.sin(angle) * (h / 2 - (mini ? 26 : 46)),
            ];
          })
        : graphLayout(
            group.map((j) => graph[j]),
            (n) => n.links.filter((j) => map.has(j)).map((j) => map.get(j)),
            w,
            h,
          );
    state.lastKey = key;
  }
  const pos = new Map(
    group.map((j, k) => {
      let [x, y] = state.positions[k];
      if (!mini) {
        x = (x - w / 2) * scale + pan[0] + w / 2;
        y = (y - h / 2) * scale + pan[1] + h / 2;
      }
      return [j, [x, y]];
    }),
  );
  const edges = [],
    points = [],
    marked = [],
    dense = group.length > 18 && !mini;
  const ranks = [...group].sort(
    (a, b) => (b === i ? 500 : 0) - (a === i ? 500 : 0) || connected(b).length - connected(a).length,
  );
  for (const j of ranks) {
    const [x, y] = pos.get(j);
    for (const k of graph[j].links) {
      if (!pos.has(k)) continue;
      const [u, v] = pos.get(k),
        strong = k === i || j === i;
      edges.push(
        '<line x1="' +
          x +
          '" y1="' +
          y +
          '" x2="' +
          u +
          '" y2="' +
          v +
          '" stroke="var(--' +
          (strong ? 'green' : 'dim') +
          ')" stroke-width="' +
          (strong ? 1.4 : 1) +
          '" opacity="' +
          (strong ? 0.6 : dense ? 0.19 : 0.32) +
          '"/>',
      );
    }
    const size = mini
      ? i === j
        ? 14
        : 8
      : i === j
        ? 18
        : Math.min(17, (dense ? 6 : 10) + 2 * Math.sqrt(graph[j].incoming.length));
    const file = j >= base,
      title = esc(graph[j].title);
    const t = file
      ? esc(graph[j].title.slice(0, 7))
      : notes[j].type === 1 && notes[j].date
        ? esc(notes[j].date.slice(5))
        : label(notes[j], mini ? 5 : dense ? 9 : 11);
    const wide = Math.max(29, Math.min(110, t.length * 12));
    if (!mini && (x < -40 || x > w + 40 || y < -30 || y > h + 30)) continue;
    const show =
      !dense ||
      j === i ||
      ((connected(j).length > 1 || scale > 1.2) &&
        x > wide / 2 &&
        x < w - wide / 2 &&
        y > 0 &&
        y < h - 35 &&
        !marked.some(([m, n, d]) => Math.abs(x - m) < (wide + d) / 2 + 9 && Math.abs(y - n) < 27));
    if (show) marked.push([x, y, wide]);
    const shift = Math.max(wide / 2 + 2 - x, Math.min(0, w - wide / 2 - 2 - x));
    points.push(
      btn(
        file ? 'file:' + (j - base) : 'open:' + j,
        '<i class="dot" style="' +
          (file ? 'border-radius:1px;transform:rotate(45deg)' : '') +
          '"></i><span style="transform:translateX(' +
          shift +
          'px)" class="label ' +
          (show ? '' : 'spare') +
          '">' +
          t +
          '</span>',
        '',
        'nd' + (i === j ? ' here' : ''),
        'data-node="' +
          j +
          '" title="' +
          title +
          '" aria-label="打开' +
          title +
          '" style="left:' +
          x +
          'px;top:' +
          y +
          'px;--s:' +
          size +
          'px;--node:' +
          (file ? 'var(--warm)' : color(notes[j])) +
          ';z-index:' +
          (j === i ? 3 : 1) +
          '"',
      ),
    );
  }
  const zoom = canvas.querySelector('.zoom');
  canvas.innerHTML =
    '<svg class="edges" aria-hidden="true">' +
    edges.join('') +
    '</svg>' +
    points.join('') +
    (mini
      ? ''
      : '<span class="muted floor">' +
        group.filter((k) => k < base).length +
        ' 篇' +
        (files.length ? ' · ' + group.filter((k) => k >= base).length + ' 个附件 ◆' : '') +
        ' · ' +
        edges.length +
        ' 条链接</span>');
  if (zoom) canvas.append(zoom);
  if (!mini && canvas.dataset.listeners !== 'ready') {
    canvas.dataset.listeners = 'ready';
    const redraw = () => draw(el, data, view, state);
    canvas.onwheel = (e) => {
      e.preventDefault();
      state.scale = Math.max(0.7, Math.min(4.5, state.scale * (e.deltaY > 0 ? 0.89 : 1.12)));
      redraw();
    };
    bindPan(canvas, state, redraw);
  }
}
