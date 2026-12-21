import { z } from 'zod';

const sourceSchema = z.strictObject({
  current: z.boolean(),
  shelf: z.boolean(),
  work: z.boolean(),
  viewpoints: z.boolean(),
  daily: z.boolean(),
  inbox: z.boolean(),
});
const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
export const defaultCompanionSchema = z.strictObject({ defaultId: identifier });
export const preferencesSchema = z.strictObject({ defaultId: identifier, sources: sourceSchema });
export const profileSchema = z.strictObject({
  id: identifier,
  name: z
    .string()
    .trim()
    .regex(/^[\p{L}\p{N}·]{1,16}$/u),
  description: z.string().trim().min(1).max(120),
});
export const recallChoice = z.strictObject({
  token: z.uuid(),
  approved: z.boolean(),
  selected: z
    .array(z.uuid())
    .max(3)
    .refine((ids) => ids.length === new Set(ids).size)
    .optional(),
});

export const companionRequest = z.union([
  z
    .strictObject({
      ids: z
        .array(identifier)
        .min(1)
        .refine((ids) => new Set(ids).size === ids.length),
      mode: z.enum(['independent', 'exchange']),
      recall: recallChoice.optional(),
    })
    .refine(({ ids, mode }) => mode !== 'exchange' || ids.length === 2),
  z.strictObject({ accept: z.uuid(), query: z.string().trim().min(1).max(128).optional() }),
  z.strictObject({ retryWeb: z.literal(true) }),
  z.strictObject({ retrySpeech: z.uuid(), retryWeb: z.literal(true).optional() }),
]);
