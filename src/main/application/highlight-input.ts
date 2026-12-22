import { z } from 'zod';

const id = z.uuid().transform((value) => value.toLowerCase());
const colorId = z.string().regex(/^[a-z0-9_-]{1,80}$/iu);
const offset = z.int().min(0).max(1_000_000_000);
export const highlightPart = z
  .strictObject({
    page: z.int().min(1).max(1000000).nullable().optional(),
    start: offset,
    end: offset,
    text: z
      .string()
      .min(1)
      .max(200000)
      .refine((text) => !!text.trim() && !/\p{Surrogate}/u.test(text)),
  })
  .refine((p) => p.end > p.start);
const parts = z
  .array(highlightPart)
  .min(1)
  .max(1000)
  .refine(
    (ps) =>
      ps.reduce((n, p) => n + p.text.length, 0) <= 200000 &&
      ps.every((p, i) => {
        if (!i) return true;
        const prev = ps[i - 1];
        return (
          (p.page ?? 0) > (prev.page ?? 0) || ((p.page ?? 0) === (prev.page ?? 0) && p.start >= prev.end)
        );
      }),
  );
const source = {
  kind: z.enum(['book', 'work', 'note', 'mine', 'reply', 'review', 'viewpoint', 'research', 'project']),
  sourceId: z
    .string()
    .min(1)
    .max(2048)
    .regex(/^[^\p{Cc}]+$/u),
  title: z.string().max(512),
  version: z.string().max(256).optional(),
  turnId: z.string().min(1).max(200).optional(),
  author: z.string().max(160).optional(),
};
const thought = z.string().max(12000).optional();
// File locations are resolved by the host against a verified snapshot, never accepted from the client.
const location = { commit: z.string().max(64).optional(), locator: z.string().max(32000).optional() };
export const frozenReference = z.strictObject({ ...source, ...location, markId: id, parts, thought });
export const highlightEnvelope = z.strictObject({
  refs: z.array(frozenReference).max(128),
  draftId: id,
  prior: z.array(id).optional(),
  scope: z.enum(['normal', 'selection', 'only']),
});
const mark = z.strictObject({ ...source, id: id.optional(), parts, color: colorId, thought });
const revision = z.int().min(1);
const color = z.strictObject({
  id: colorId,
  hex: z.string().regex(/^#[a-fA-F0-9]{6}$/),
  name: z.string().trim().max(60),
});
const ref = z.strictObject({ markId: id, parts: parts.optional(), withThought: z.boolean().optional() });
const draft = z.strictObject({
  id: id.optional(),
  revision: revision.optional(),
  threadId: id.optional(),
  question: z.string().max(12000),
  refs: z
    .array(ref)
    .max(128)
    .refine((a) => new Set(a.map((r) => r.markId)).size === a.length),
  device: z.string().min(1).max(80),
  partnerId: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,39}$/)
    .optional(),
  scope: z.enum(['normal', 'selection', 'only']),
  route: z.enum(['auto', 'independent', 'full', 'fork']),
  workId: id.optional(),
});
const ids = z.array(id).min(1).max(5000);
export const submitted = z.strictObject({ id, revision });
export const highlightCommand = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('mark'), mark }),
  z.strictObject({ type: z.literal('paint'), ids, color: colorId }),
  z.strictObject({ type: z.literal('color'), color }),
  z.strictObject({ type: z.literal('remove'), ids, keepThought: z.boolean() }),
  z.strictObject({ type: z.literal('draft'), draft }),
  submitted.extend({ type: z.literal('discard') }),
  z.strictObject({ type: z.literal('deleteThread'), id }),
  z.strictObject({ type: z.literal('cancel'), id }),
]);
const date = z.iso.datetime();
export const highlightData = z.strictObject({
  version: z.literal(1),
  colors: z.array(color),
  marks: z.array(
    mark.extend({
      ...location,
      id,
      createdAt: date,
      updatedAt: date,
      retired: z.boolean().optional(),
      originMark: id.optional(),
      thoughtOnly: z.boolean().optional(),
      detached: z.boolean().optional(),
      parts: z.array(highlightPart),
    }),
  ),
  drafts: z.array(
    draft.extend({
      id,
      revision,
      updatedAt: date,
      snapshots: z.array(frozenReference).optional(),
      following: id.optional(),
    }),
  ),
  sent: z.record(id, id),
});
export type HighlightData = z.infer<typeof highlightData>;
export type Mark = HighlightData['marks'][number];
export type Draft = HighlightData['drafts'][number];
export type Reference = z.infer<typeof frozenReference>;
export type Highlights = z.infer<typeof highlightEnvelope>;
export type HighlightCommand = z.infer<typeof highlightCommand>;
