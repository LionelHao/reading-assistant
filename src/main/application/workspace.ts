import { z } from 'zod';
import { highlightCommand, submitted } from './highlight-input.ts';
import { companionRequest } from './companion-input.ts';
import { digest, RagError } from './personal-rag.ts';

export const workspaceRequest = z.strictObject({
  requestId: z.uuid(),
  session: z.uuid(),
  method: z.enum([
    'highlights:read',
    'highlights:change',
    'highlights:ask',
    'workspace:status',
    'settings:companions',
    'sync:viewpoints',
    'discussion:list',
    'discussion:create',
    'discussion:get',
    'discussion:ask',
    'discussion:dismiss',
    'discussion:propose',
    'discussion:respond',
    'discussion:quality',
    'discussion:rate',
    'discussion:cancel',
    'discussion:resolve-citation',
    'vault:open',
    'vault:draft',
    'vault:preview',
    'vault:publish',
    'writing:list',
    'writing:get',
    'writing:create',
    'writing:project',
    'writing:idea',
    'writing:sources',
    'writing:start-from-viewpoint',
    'writing:edit',
    'writing:change',
    'writing:cancel',
    'writing:ask',
    'writing:progress',
    'writing:preview',
    'writing:publish',
    'writing:cancel-preview',
    'quality:read',
    'quality:change',
  ]),
  args: z.array(z.unknown()).max(4),
});
export type WorkspaceRequest = z.infer<typeof workspaceRequest>;
export type WorkspaceHandler = (
  owner: string,
  request: WorkspaceRequest,
  signal: AbortSignal,
) => Promise<unknown>;

const offset = z.int().nonnegative();
const range = z.strictObject({ page: z.int().positive(), start: offset, end: offset });
const anchor = z.union([
  z.strictObject({ scope: z.literal('document') }),
  z.strictObject({
    scope: z.literal('selection'),
    text: z.string().trim().min(1).max(4000),
    page: z.int().positive().nullable().optional(),
    start: offset.optional(),
    end: offset.optional(),
    highlighted: z.boolean().optional(),
    pdfRanges: z.tuple([range, range]).optional(),
  }),
]);

// The desktop services validate writing, quality and vault inputs. The remaining
// methods have no common IPC validator, so check their full wire shape here.
export function checkWorkspaceRequest(data: unknown) {
  const parsed = workspaceRequest.safeParse(data);
  if (!parsed.success) throw new RagError('invalid_request');
  const { method, args } = parsed.data;
  const id = z.uuid();
  const qualityOwner = z.union([z.strictObject({ work: id }), z.strictObject({ highlight: id })]);
  const contracts = {
    'highlights:read': z.tuple([]),
    'highlights:change': z.tuple([highlightCommand]),
    'highlights:ask': z.tuple([submitted]),
    'workspace:status': z.tuple([]),
    'settings:companions': z.tuple([]),
    'sync:viewpoints': z.tuple([]),
    'discussion:list': z.tuple([digest]),
    'discussion:create': z.tuple([digest, anchor]),
    'discussion:get': z.tuple([id]),
    'discussion:cancel': z.tuple([id]),
    'discussion:ask': z
      .tuple([id, z.string().max(12000), id.nullable(), companionRequest.nullable()])
      .refine(([, question, retry, options]) =>
        options && 'accept' in options
          ? question === '' && !retry
          : Boolean(question.trim()) && !(options && 'recall' in options),
      ),
    'discussion:dismiss': z.tuple([id, id]),
    'discussion:propose': z.tuple([id]),
    'discussion:respond': z.tuple([id, id, z.boolean()]),
    'discussion:quality': z.tuple([id]),
    'discussion:rate': z.tuple([id, z.unknown()]),
    'discussion:resolve-citation': z.tuple([id, id, id, z.int().positive()]),
    'vault:open': z.tuple([]),
    'vault:draft': z.tuple([z.unknown()]),
    'vault:preview': z.tuple([z.unknown()]),
    'vault:publish': z.tuple([id]),
    'writing:progress': z.tuple([id]),
    'writing:cancel': z.tuple([id]),
    'writing:ask': z.tuple([z.unknown()]),
    'quality:read': z.tuple([qualityOwner]),
    'quality:change': z.tuple([qualityOwner, z.unknown()]),
  };
  for (const [key, validator] of Object.entries(contracts)) {
    if (key === method && !validator.safeParse(args).success) throw new RagError('invalid_request');
  }
  return parsed.data;
}
