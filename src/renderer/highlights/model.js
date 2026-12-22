export const kinds = {
  book: '书摘',
  work: '手稿',
  note: '笔记',
  mine: '我的发言',
  reply: '伙伴回复',
  review: '思想回顾',
  viewpoint: '提炼观点',
  research: '长期研究',
  project: '项目',
};
export const scopes = { normal: '按需查阅', selection: '不再查阅', only: '仅这几段' };
export const excerpt = (mark) => mark.parts.map((part) => part.text).join('…');
export const speech = (kind) => kind === 'mine' || kind === 'reply';
export const contextOf = (kind) => (speech(kind) ? 'discussion' : kind);

export function noteLocation(mark, compact = false) {
  if (mark.kind !== 'note' || (!mark.commit && !mark.locator)) return '';
  return [
    !compact && mark.sourceId,
    mark.commit && '提交 ' + (compact ? mark.commit.slice(0, 10) : mark.commit),
    mark.locator,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function sourceLabel(mark, compact = false) {
  const pages = [...new Set(mark.parts.map((p) => p.page).filter(Boolean))];
  const version = mark.kind === 'work' && mark.version ? '第 ' + mark.version + ' 稿' : '';
  return [
    mark.author || kinds[mark.kind],
    mark.title,
    version,
    noteLocation(mark, compact),
    pages.length && '第 ' + pages.join('、') + ' 页',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function routeLabel(draft, marks, thread) {
  if (thread) return [...new Set([thread.title, thread.route].filter(Boolean))].join(' · ');
  if (draft.route === 'independent') return '独立讨论';
  if (draft.route === 'fork') return '不带前文另问';
  const works = new Map(marks.filter((m) => m.kind === 'work').map((m) => [m.sourceId, m.title]));
  if (draft.route === 'full') return (works.get(draft.workId) || '作品') + ' · 全文讨论';
  if (works.size > 1) return '跨稿对照';
  if (works.size) return works.values().next().value + ' · 局部讨论';
  if (!marks.length) return '新讨论';
  const m = marks[0];
  if (marks.every((item) => item.sourceId === m.sourceId && contextOf(item.kind) === contextOf(m.kind)))
    return m.title;
  return marks.every((item) => item.kind === 'book') ? '跨书讨论' : '多来源讨论';
}

const normalize = (s) => s.normalize('NFKC').toLocaleLowerCase();
export function groupsOf(state, { kind, id, term, tone, thoughts }) {
  const groups = new Map();
  const words = normalize(term.trim()).split(/\s+/u);
  for (const mark of state.marks) {
    if (mark.unavailable || mark.retired || !!thoughts !== !!mark.thoughtOnly) continue;
    const scene = contextOf(mark.kind);
    if (kind && kind !== scene) continue;
    if (['review', 'viewpoint', 'research'].includes(kind) && id && mark.sourceId !== id) continue;
    if (tone && mark.color !== tone) continue;
    const name = state.colors.find((c) => c.id === mark.color)?.name;
    const haystack = normalize([sourceLabel(mark), mark.thought, name, excerpt(mark)].join('\n'));
    if (!words.every((word) => haystack.includes(word))) continue;
    const key = JSON.stringify([scene, mark.sourceId]);
    const group = groups.get(key) || {
      key,
      scene,
      id: mark.sourceId,
      title: mark.title,
      rows: [],
      recent: '',
    };
    group.rows.push(mark);
    if (group.recent < mark.createdAt) group.recent = mark.createdAt;
    groups.set(key, group);
  }
  const result = Array.from(groups.values());
  for (const group of result) {
    const turns = state.threads.find((t) => t.id === group.id)?.turns || [];
    const turn = (m) => turns.findIndex((t) => t.id === m.turnId);
    group.rows.sort(
      (a, b) =>
        (group.scene === 'discussion'
          ? turn(a) - turn(b) || Number(a.kind === 'reply') - Number(b.kind === 'reply')
          : 0) ||
        (group.scene === 'work' ? Number(b.version) - Number(a.version) : 0) ||
        (a.parts[0]?.page || 0) - (b.parts[0]?.page || 0) ||
        (a.parts[0]?.start || 0) - (b.parts[0]?.start || 0),
    );
  }
  return result.sort((a, b) => Number(b.id === id) - Number(a.id === id) || b.recent.localeCompare(a.recent));
}

// Edits always keep UTF-16 offsets in the original location, including after several middle cuts.
export function slicePart(part, from, to) {
  const text = part.text.slice(from, to);
  return text.trim() && text.isWellFormed()
    ? [{ ...part, text, start: part.start + from, end: part.start + to }]
    : [];
}
export function cut(parts, index, start, end, keep = false) {
  const p = parts[index];
  if (start < 0 || end > p.text.length || start >= end || !p.text.slice(start, end).isWellFormed())
    return parts;
  if (keep) return slicePart(p, start, end);
  return [
    ...parts.slice(0, index),
    ...slicePart(p, 0, start),
    ...slicePart(p, end, p.text.length),
    ...parts.slice(index + 1),
  ];
}
export function onlyText(parts) {
  return parts.flatMap((part) =>
    [...part.text.matchAll(/[^\n\r]+/gu)].flatMap((m) => {
      if (
        /^(?:[-—–\s]*\d+[-—–\s]*|第\s*\d+\s*页|(?:图|表|图注|图例|图示|页码|页眉|页脚|Figure|Table)(?=[\s:：.\d]|$).*)$/iu.test(
          m[0].trim(),
        )
      )
        return [];
      return slicePart(part, m.index, m.index + m[0].length);
    }),
  );
}

export function markInput(mark) {
  const { id, kind, sourceId, title, version, turnId, author, parts, color, thought } = mark;
  return Object.fromEntries(
    Object.entries({ id, kind, sourceId, title, version, turnId, author, parts, color, thought }).filter(
      ([, v]) => v !== undefined,
    ),
  );
}
export function draftInput(draft, network = false) {
  const { id, revision, threadId, question, device, partnerId, scope, route, workId } = draft;
  const refs = network
    ? draft.refs.map(({ markId, parts, withThought }) => ({
        markId,
        ...(parts && { parts }),
        ...(withThought && { withThought }),
      }))
    : structuredClone(draft.refs);
  return Object.fromEntries(
    Object.entries({
      id,
      revision,
      threadId,
      question,
      refs,
      device,
      partnerId,
      scope,
      route,
      workId,
    }).filter(([, v]) => v !== undefined),
  );
}
