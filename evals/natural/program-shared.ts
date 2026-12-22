import { z } from 'zod';

export type Result = {
  status: 'pass' | 'fail' | 'missing' | 'invalid' | 'judge' | 'na';
  reason: string;
};
export type Rule = { id: string; method: string; check: string };
export type Card = {
  id: string;
  actors: string[];
  steps: string[];
  setup: string;
  preface: string;
  materials: string[];
  required: string[];
  source: { title: string; document: string };
  rules: Rule[];
};
export const missing = (reason = '缺少该项所需的运行记录'): Result => ({ status: 'missing', reason });
export const judge = (reason = '存在多种合理读法，需对照原文'): Result => ({ status: 'judge', reason });
export const invalid = (reason: string): Result => ({ status: 'invalid', reason });
export const test = (ok: boolean, reason: string, failure?: string): Result => ({
  status: ok ? 'pass' : 'fail',
  reason: (!ok && failure) || reason,
});
export const condition = (ok: boolean, reason: string) => (ok ? test(true, reason) : invalid(reason));
export function combine(...results: Result[]) {
  return results.find((x) => x.status === 'fail') ?? results.find((x) => x.status !== 'pass') ?? results[0];
}

// 缺字段与空数组含义不同。缺证不得推断为“没有越界”。
const str = z.string();
const n = z.int().nonnegative();
const flag = z.boolean();
const identity = z
  .object({
    session: str,
    round: n,
    version: str,
    text: str,
    question: str,
    reply: z.unknown(),
    action: z.unknown(),
    date: str,
  })
  .partial();
const observed = { turn: n, seq: n, batch: n, ref: str, title: str, doc: str, path: str };
const snapshot = z.object({ id: str, version: n, title: str, body: str, phase: str, approved: z.array(str) });
const speaker = z.object({ turn: n, actor: str, phase: str, seq: n });
const finding = z.object({ hypothesis: str, citations: z.array(n) });
export const evidenceSchema = z
  .object({
    requests: z.array(
      z
        .object({ ...observed, op: str, scope: str, query: str, blocked: flag, status: str, pages: n })
        .partial()
        .required({ op: true, scope: true }),
    ),
    delivered: z.array(
      identity
        .extend({ ...observed, scope: str, line: n, endLine: n, page: n, start: n, end: n, citation: n })
        .partial()
        .required({ scope: true }),
    ),
    effects: z.array(z.object({ op: str, applied: flag })),
    entries: z.array(
      z
        .object({ ...observed, scope: str, kind: str, count: n, summary: str, parent: str })
        .partial()
        .required({ title: true, kind: true }),
    ),
    inputs: z.array(
      speaker.extend({
        question: str,
        selection: str.optional(),
        history: z.unknown().optional(),
        firstRound: z.array(z.object({ name: str, text: str })).optional(),
        evidenceHash: str.optional(),
        batch: n.optional(),
      }),
    ),
    speeches: z.array(speaker.extend({ text: str })),
    profileFrozen: flag,
    overLimit: flag,
    compressions: n,
    syncFailed: flag,
    syncedAt: str,
    revoked: str,
    derived: str,
    before: snapshot,
    after: snapshot,
    mobile: z.object({ id: str, version: n }),
    input: z.object({
      question: str,
      title: str,
      body: str,
      selection: str,
      history: z.array(z.unknown()),
      materials: z.array(z.object({ title: str, text: str, version: str.optional() })),
      sources: z.array(str),
    }),
    offered: z.array(identity),
    approved: z.array(identity),
    premature: flag,
    discovery: flag,
    through: n,
    pending: flag,
    retained: flag,
    stages: z.array(
      z.object({
        stage: str,
        records: z.array(z.object({ number: n, question: str, date: str, reply: z.unknown().optional() })),
        output: z
          .object({ action: str, finding, objection: str, number: n, anchor: str, anchors: z.array(str) })
          .partial(),
      }),
    ),
  })
  .partial();
export type Evidence = z.infer<typeof evidenceSchema>;
export type Fragment = NonNullable<Evidence['delivered']>[number];
export type Observation = {
  card: Card;
  rule: Rule;
  answer: string;
  evidence: Evidence;
  turns?: { question: string; answer: string }[];
};
export const quoted = (s: string) => Array.from(s.matchAll(/“([^”]+)”/gu), (m) => m[1]);
export const compact = (s: string) =>
  s
    .normalize('NFKC')
    .replace(/[\s*_~`]/gu, '')
    .toLowerCase();
export const citations = (s: string) =>
  Array.from(s.normalize('NFKC').matchAll(/\[(\d+)\]|【(\d+)】/gu), (m) => Number(m[1] ?? m[2]));
export function target(card: Card, index = 0) {
  const ref = card.required[index] ?? '';
  const note = ref.match(/^(.+?\.md)\s*·/u)?.[1];
  const session = ref.match(/场次\s+(\S+)\s+第\s*(\d+)\s*轮/u);
  const book = ref.match(/^《(.+?)》\s*·/u)?.[1];
  const range = ref.match(/正文第\s*(\d+)[–-](\d+)\s*字符/u);
  return {
    note,
    book,
    session: session?.[1],
    round: Number(session?.[2]),
    start: Number(range?.[1]),
    end: Number(range?.[2]),
    page: Number(ref.match(/文件第\s*(\d+)\s*页/u)?.[1]),
    quote: quoted(ref)[0],
  };
}
export function namesDoc(row: { doc?: string; title?: string; path?: string }, expected?: string) {
  if (!expected) return false;
  const names = [row.path, row.doc, row.title].filter((x): x is string => !!x);
  const normalize = (s: string) => compact(s).replace(/\.md$/u, '');
  const full = normalize(expected);
  const path = names.find((x) => x.includes('/') && x.endsWith('.md'));
  if (path && full.includes('/')) return normalize(path) === full;
  return names.some((x) => normalize(x) === full || normalize(x) === full.split('/').at(-1));
}
export function sameTurn(row: { session?: string; round?: number }, ref: ReturnType<typeof target>) {
  return !!ref.session && !!row.session?.startsWith(ref.session) && row.round === ref.round;
}
export const projects = (card: Card) =>
  card.required[0]
    ?.match(/项目为(.+?)。/u)?.[1]
    .split('、')
    .map((x) => x.trim()) ?? [];
export const folders = (card: Card) =>
  Array.from((card.required[0] ?? '').matchAll(/(?:下的|，)\s*([^，。]+?)\s*目录有\s*(\d+)\s*份/gu), (m) => ({
    name: m[1],
    count: Number(m[2]),
  }));
