import { z } from 'zod';

export const id = z.uuid().toLowerCase();
const ids = (max = 10000) =>
  z
    .array(id)
    .max(max)
    .refine((items) => new Set(items).size === items.length);
const title = z
  .string()
  .trim()
  .min(1)
  .max(400)
  .regex(/^[^\p{Cc}]+$/u);
const settings = { questions: z.boolean(), reviews: z.boolean() };
const sessions = ids();
export const changeSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('create'), title, sessions, parents: ids(2).optional() }),
  z.strictObject({ type: z.literal('rename'), id, title }),
  z.strictObject({ type: z.literal('relate'), id, other: id, linked: z.boolean() }),
  z.strictObject({ type: z.literal('sources'), id, sessions }),
  z.strictObject({ type: z.literal('mark'), session: id, marked: z.boolean() }),
  z.strictObject({ type: z.literal('settings'), ...settings }),
]);
export const pendingDeletionSchema = z.strictObject({ session: id, questions: ids(), reviews: ids() });
export const deletionSchema = pendingDeletionSchema.omit({ session: true }).extend({ token: id });

const sha = z.string().regex(/^[0-9a-f]{40}$/u);
const discussionPath =
  /^20-Areas\/阅读\/书籍\/[\p{L}\p{N} _-]{1,120}-([a-f0-9]{12})\/讨论\/([a-f0-9-]{36})\/第(\d{4,9})轮\.md$/u;
const source = z
  .strictObject({
    session: id,
    title: z.string().min(1).max(512),
    round: z.int().positive(),
    number: z.int().positive(),
    date: z.iso.date(),
    path: z.string().max(640).optional(),
    sha: sha.optional(),
    oid: sha.optional(),
    locator: z
      .string()
      .regex(/^L[1-9]\d*-L[1-9]\d*$/u)
      .optional(),
    version: z
      .string()
      .regex(/^[a-f0-9]{12}$/u)
      .optional(),
  })
  .refine((s) => {
    if (s.path === undefined) return true;
    const match = discussionPath.exec(s.path);
    return (
      !!match &&
      (s.version === undefined || match[1] === s.version) &&
      match[2] === s.session &&
      Number(match[3]) === s.round
    );
  });
const sources = z
  .array(source)
  .max(9)
  .refine((rows) => {
    const sessions = new Set(rows.map((row) => row.session));
    return (
      sessions.size <= 3 &&
      [...sessions].every((session) => rows.filter((row) => row.session === session).length <= 3) &&
      new Set(rows.map((row) => row.number)).size === rows.length &&
      new Set(rows.map((row) => row.session + '/' + row.round)).size === rows.length
    );
  });
export const reviewSchema = z.strictObject({
  id,
  createdAt: z.iso.datetime({ offset: true }),
  prompt: z.string().trim().min(1).max(800),
  reply: z.string().max(1_000_000),
  state: z.enum(['streaming', 'complete', 'failed', 'cancelled', 'interrupted']),
  sources,
  parentId: id.optional(),
});
export const storedQuestion = z
  .strictObject({
    id,
    title,
    versions: z.array(title).min(1),
    parents: ids(2),
    parentVersions: z.array(z.int().positive()).max(2),
    related: ids(),
    sessions,
    invalid: ids(),
  })
  .refine((q) => q.title === q.versions.at(-1) && q.parents.length === q.parentVersions.length);
export const storedReview = reviewSchema.extend({ invalid: ids() });
const revision = z.int().positive();
const time = z.iso.datetime({ offset: true });
const decision = {
  reviewId: id,
  choice: z.enum(['accept', 'reject', 'close']),
  reason: z.string().trim().max(800),
};
const status = z.enum(['waiting', 'settled', 'paused', 'archived']);
const project = { questionId: id, revision };
const text = z.string().trim().min(1).max(1200);
export const researchFindingSchema = z.strictObject({
  hypothesis: text,
  alternative: text,
  challenge: text,
  gap: text,
  progress: text,
  followUp: text,
  citations: z
    .array(z.int().min(1).max(9))
    .min(1)
    .max(9)
    .refine((items) => new Set(items).size === items.length),
});

// Renderer commands must never accept a finding, a timestamp or a source.
export const researchCommandSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('begin'), questionId: id }),
  z.strictObject({ type: z.literal('answer'), ...project, reviewId: id, text: text.max(800) }),
  z.strictObject({ type: z.literal('status'), ...project, status }),
  z.strictObject({ type: z.literal('decide'), ...project, ...decision }),
]);
export const researchAppendSchema = z.strictObject({
  ...project,
  questionVersion: revision,
  finding: researchFindingSchema,
});
export const storedResearch = z
  .strictObject({
    ...project,
    createdAt: time,
    status,
    editions: z.array(
      researchFindingSchema.extend({
        reviewId: id,
        createdAt: time,
        questionVersion: revision,
        author: z.literal('discovery'),
        responses: z.array(z.strictObject({ text: text.max(800), createdAt: time })).optional(),
      }),
    ),
    decisions: z.array(z.strictObject({ ...decision, createdAt: time })),
  })
  .refine(({ editions, decisions }) => {
    const reviews = new Set(editions.map((e) => e.reviewId));
    return reviews.size === editions.length && decisions.every((d) => reviews.has(d.reviewId));
  });
export const headerSchema = z.strictObject({
  revision: z.int().nonnegative(),
  settings: z.strictObject(settings),
  marks: ids(),
  removed: ids(),
});

export function validated<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw Error('思想回顾的记录或操作无效。');
  return result.data;
}
