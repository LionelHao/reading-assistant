export function referenceText(
  ref: { parts: { text: string }[]; thought?: string; author?: string; kind: string },
  strict = false,
) {
  const body = ref.parts.map((part) => part.text).join('…');
  const author = ref.kind === 'mine' ? '我' : ref.kind === 'reply' ? ref.author || '伙伴' : undefined;
  return [
    !strict && author ? '【' + author + '】' : '',
    body,
    ref.thought ? '\n我的想法　' + ref.thought : '',
  ].join('');
}

export interface Origin {
  kind: string;
  sourceId: string;
  version?: string;
  turnId?: string;
  author?: string;
}
interface Part {
  page?: number | null;
  start: number;
  end: number;
  text: string;
}
export function sameOrigin(a: Origin, b: Origin) {
  return (
    a.kind === b.kind &&
    a.sourceId === b.sourceId &&
    a.version === b.version &&
    a.turnId === b.turnId &&
    a.author === b.author
  );
}
export function sameSelection(a: Part[], b: Part[]) {
  return (
    a.length === b.length &&
    a.every(
      (p, i) =>
        p.start === b[i].start &&
        p.end === b[i].end &&
        (p.page ?? null) === (b[i].page ?? null) &&
        p.text === b[i].text,
    )
  );
}
export function containsSelection(full: Part[], crop: Part[]) {
  return crop.every((p) =>
    full.some((q) => {
      if ((p.page ?? null) !== (q.page ?? null) || p.start < q.start || p.end > q.end) return false;
      if (sameSelection([p], [q])) return true;
      return q.text.slice(p.start - q.start, p.end - q.start) === p.text;
    }),
  );
}
export function destination(route: string, refs: Origin[]) {
  const works = [...new Set(refs.filter((r) => r.kind === 'work').map((r) => r.sourceId))];
  const books = new Set(refs.filter((r) => r.kind === 'book').map((r) => r.sourceId));
  if (route === 'fork' || route === 'independent' || !refs.length)
    return { route: '独立讨论', isolated: route === 'fork' };
  if (works.length > 1) return { route: '跨稿对照' };
  if (works.length === 1) return { route: '局部讨论', workId: works[0] };
  if (refs.every((r) => r.kind === 'book')) return { route: books.size > 1 ? '跨书讨论' : '本书讨论' };
  if (refs.every((r) => sameOrigin(r, refs[0])))
    return { route: refs[0].kind === 'note' ? '笔记讨论' : '独立讨论' };
  return { route: '多来源讨论' };
}
