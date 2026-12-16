export const writingSources = ['shelf', 'work', 'daily', 'inbox', 'viewpoints', 'works'] as const;
export const actions = ['discuss', 'draft', 'suggest', 'rewrite'] as const;
export const phases = ['idea', 'draft', 'editing', 'final', 'published'] as const;
export type WritingSource = (typeof writingSources)[number];
export type Phase = (typeof phases)[number];
export interface WritingRun {
  action: (typeof actions)[number];
  question: string;
  title: string;
  body: string;
  selection?: string;
  partner: { name: string; soul: string };
  history: { question: string; reply: string; name: string }[];
  materials: { title: string; text: string }[];
  sources: WritingSource[];
  signal: AbortSignal;
  search(source: WritingSource, query: string): Promise<{ title: string; text: string }[]>;
  onText(delta: string): Promise<void>;
  validate?(): Promise<void>;
}

export interface Anchor {
  start: number;
  end: number;
  text: string;
  exact: boolean;
}
export interface Manuscript {
  version: number;
  title: string;
  body: string;
  phase: Phase;
}
export function requireCurrent(work: Manuscript, version: number) {
  if (work.version !== version) throw Error('稿件已有新版，请重新打开作品核对后再试。');
}
export function requireEditable(work: Manuscript) {
  if (work.phase === 'final' || work.phase === 'published') throw Error('请先选择继续修订。');
}
export function validAnchor(body: string, anchor: Anchor) {
  return (
    anchor.start >= 0 &&
    anchor.end > anchor.start &&
    anchor.end <= body.length &&
    (!anchor.exact || body.slice(anchor.start, anchor.end) === anchor.text)
  );
}
export function replaceSelection(
  work: Manuscript,
  selection: Anchor | undefined,
  reply: string,
  protectedText: string[],
) {
  requireEditable(work);
  if (!selection?.exact || !validAnchor(work.body, selection))
    throw Error('请在当前版本重新选中连续的原文。');
  if (!reply.trim()) throw Error('没有可替换的内容。');
  for (const text of protectedText) {
    for (
      let position = work.body.indexOf(text);
      position >= 0;
      position = work.body.indexOf(text, position + 1)
    ) {
      if (position < selection.end && position + text.length > selection.start)
        throw Error('选区包含作者保护的文字，请先核对。');
    }
  }
  const next = work.body.slice(0, selection.start) + reply + work.body.slice(selection.end);
  if (next.length > 500000) throw Error('修改后正文过长。');
  return next;
}
