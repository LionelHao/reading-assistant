import { highlightEnvelope } from './highlight-input.ts';
import { z } from 'zod';
import { actions, phases, writingSources } from '../domain/writing.ts';

export const id = z.uuid();
export const name = z.string().trim().min(1).max(80);
export const idea = z.string().trim().min(1).max(8000);
const title = z.string().max(160);
const body = z.string().max(500000);
const version = z.int().positive();
export const sources = z
  .array(z.enum(writingSources))
  .max(writingSources.length)
  .refine((v) => v.length === new Set(v).size);
export const createInput = z.strictObject({
  title: title.optional(),
  projectId: id.nullable().optional(),
  idea: z.string().max(8000).optional(),
});
export const editInput = z.strictObject({ id, version, title, body, checkpoint: z.boolean() });
export const changeInput = z.strictObject({
  id,
  version,
  op: z.enum([
    'undo',
    'restore',
    'branch',
    'apply',
    'reject',
    'finalize',
    'revise',
    'protect',
    'unprotect',
    'approve',
    'revoke',
  ]),
  key: z.string().max(8000).optional(),
});
const selection = z.strictObject({
  start: z.int().nonnegative(),
  end: z.int().positive(),
  text: z.string().min(1).max(8000),
  exact: z.boolean(),
});
const turnInput = {
  version,
  action: z.enum(actions),
  question: z.string().max(12000),
  partnerId: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  selection: selection.optional(),
  retryOf: id.optional(),
};
export const askInput = z.strictObject({ id, ...turnInput });
export const excerptSchema = z.strictObject({
  source: z.enum(writingSources),
  title: z.string().min(1),
  text: z.string().min(1).max(5000),
  origin: z.string().min(1),
  stamp: z.string().min(1),
  locator: z.string(),
});
const material = excerptSchema.extend({ id, approved: z.boolean() });
export const turnSchema = z.strictObject({
  personalHighlights: highlightEnvelope.optional(),
  ...turnInput,
  id,
  name: z.string(),
  partnerVersion: version,
  createdAt: z.iso.datetime(),
  reply: z.string(),
  state: z.enum(['streaming', 'complete', 'failed', 'cancelled', 'interrupted', 'truncated']),
  dependencies: z.array(id),
  error: z.string().optional(),
  applied: z.boolean().optional(),
  rejected: z.boolean().optional(),
});
const phase = z.enum(phases);
export const revisionSchema = z.strictObject({ version, title, body, phase, createdAt: z.iso.datetime() });
export const workSchema = z.strictObject({
  id,
  title,
  body,
  version,
  phase,
  updatedAt: z.iso.datetime(),
  projectId: id.nullable(),
  idea: z.string().max(8000),
  protectedText: z.array(z.string().min(1).max(8000)),
  revisions: z.array(revisionSchema),
  turns: z.array(turnSchema),
  materials: z.array(material),
  editing: z.boolean(),
  undo: z.array(version),
});
export type Work = z.infer<typeof workSchema>;
export type Turn = z.infer<typeof turnSchema>;
export type Material = z.infer<typeof material>;
export type Excerpt = z.infer<typeof excerptSchema>;
export type Revision = z.infer<typeof revisionSchema>;
export function validated<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw Error('写作数据无效，请检查输入或重新打开作品。');
  return r.data;
}
