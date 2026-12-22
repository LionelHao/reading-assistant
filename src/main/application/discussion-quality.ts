import { z } from 'zod';
import { createQualityQueue } from './quality-queue.ts';
import {
  freezeScope,
  overallReasons,
  ratings,
  replyRounds,
  singleReasons,
  writingReasons,
} from '../domain/discussion-quality.ts';

const uuid = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
const documentId = z.string().regex(/^[a-f0-9]{64}$/u);
export const ownerSchema = z.strictObject({ document: documentId, session: uuid });
const inputSchema = z.union([
  ownerSchema,
  z.strictObject({ work: z.uuid() }),
  z.strictObject({ highlight: z.uuid() }),
]);
const writingPrefix = 'writing-';
export const writingSession = z.templateLiteral([writingPrefix, z.uuid()]);
export const storedIdentity = {
  document: z.union([documentId, z.literal('writing')]),
  session: z.union([uuid, writingSession]),
};
export type WritingRounds = (work: string) => Map<string, number>;
const sessionSchema = z.object({
  highlight: z.object({ route: z.string() }).optional(),
  id: uuid,
  document: documentId,
  anchor: z.union([
    z.object({ scope: z.literal('selection').optional(), text: z.string().trim().min(1) }),
    z.object({ scope: z.literal('document'), text: z.literal('') }),
  ]),
  turns: z.array(
    z.object({
      id: uuid,
      state: z.string(),
      reply: z.string().optional(),
      speeches: z.array(z.object({ id: uuid, state: z.string(), text: z.string() })).optional(),
    }),
  ),
});

const revision = z.int().nonnegative();
const fields = { rating: z.enum(ratings), note: z.string().max(300).trim() };
const reasons = (choices: string[]) =>
  z
    .array(z.enum(choices))
    .max(choices.length)
    .refine((values) => new Set(values).size === values.length);
const replyId = z
  .string()
  .max(73)
  .refine((value) => {
    const ids = value.split('/');
    return ids.length <= 2 && ids.every((id) => uuid.safeParse(id).success);
  });
const single = {
  target: replyId,
  ...fields,
  reasons: reasons([...new Set([...singleReasons, ...writingReasons]), '生成失败']),
};
const whole = {
  target: z.literal('all'),
  ...fields,
  reasons: reasons([...overallReasons, '生成失败']),
  range: z
    .array(replyId)
    .min(1)
    .refine((ids) => new Set(ids).size === ids.length),
};
const save = { type: z.literal('save'), revision };
const commandSchema = z.union([
  z.strictObject({ ...save, ...single }),
  z.strictObject({ ...save, ...whole }),
  z.strictObject({ type: z.literal('remove'), revision, target: z.union([replyId, z.literal('all')]) }),
]);
export const storedReply = z.strictObject(single);
export const storedOverall = z.strictObject({ ...whole, round: z.int().positive() });
const recordSchema = z.strictObject({
  version: z.literal(1),
  ...storedIdentity,
  revision,
  entries: z.array(z.union([storedReply, storedOverall])),
});
type Owner = z.infer<typeof ownerSchema>;
export type QualityRecord = z.infer<typeof recordSchema>;
type Command = z.infer<typeof commandSchema>;

function replyReasons(document: string) {
  return document === 'writing' ? writingReasons : singleReasons;
}

export function validReasons(document: string, entry: { target: string; reasons: string[] }) {
  // 整场原因已在 whole 中独立校验。
  return (
    entry.target === 'all' ||
    entry.reasons.every((reason) => reason === '生成失败' || replyReasons(document).includes(reason))
  );
}

interface Sessions {
  withSession<T>(id: string, run: (session: unknown) => Promise<T>): Promise<T>;
}
export interface QualityFiles {
  read(id: string): Promise<unknown>;
  write(record: QualityRecord): Promise<void>;
  remove(id: string): Promise<void>;
}

function load(raw: unknown, owner: Owner, rounds: Map<string, number>): QualityRecord {
  if (raw === undefined) return { version: 1, ...owner, revision: 0, entries: [] };
  const invalid = '本机质量标注与讨论不匹配，已保留原记录。';
  const parsed = recordSchema.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.session !== owner.session ||
    parsed.data.document !== owner.document ||
    parsed.data.revision < parsed.data.entries.length
  )
    throw new Error(invalid);
  const seen = new Set<string>();
  for (const item of parsed.data.entries) {
    if (seen.has(item.target) || !validReasons(owner.document, item)) throw new Error(invalid);
    seen.add(item.target);
    if ('range' in item) {
      // 同步可能在已有轮次中间插入新轮次，历史标注继续按原 ID 和原轮次展示。
      const covered = new Set(item.range);
      const ordered = [...rounds.keys()].filter((id) => covered.has(id));
      const coveredTurns = new Set(ordered.map((id) => id.split('/')[0]));
      if (
        ordered.length !== item.range.length ||
        ordered.some((id, i) => id !== item.range[i]) ||
        item.round < coveredTurns.size ||
        item.round > (rounds.get(ordered[ordered.length - 1]) ?? 0)
      )
        throw new Error(invalid);
    } else if (!rounds.has(item.target)) throw new Error(invalid);
  }
  return parsed.data;
}

function checked(owner: Owner, rounds: Map<string, number>) {
  return { owner, rounds, load: (value: unknown) => load(value, owner, rounds) };
}

// 旧标注补录也要校验讨论归属、发言状态和整场范围，不能直接把存档字段转写进日志。
export function checkedDiscussion(raw: unknown, id: string) {
  const parsed = sessionSchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== id) throw new Error('请在对应的讨论中标注。');
  return checked(
    { session: id, document: parsed.data.document },
    replyRounds(
      parsed.data.highlight
        ? parsed.data.turns.map(({ id, state, reply }) => ({ id, state, reply }))
        : parsed.data.turns,
    ),
  );
}

export function checkedWriting(session: string, rounds: WritingRounds) {
  if (!writingSession.safeParse(session).success) throw new Error('无效的作品标识。');
  try {
    return checked({ document: 'writing', session }, rounds(session.slice(writingPrefix.length)));
  } catch {
    throw new Error('无法核实写作对话，请重新打开作品。');
  }
}

function changeEntry(record: QualityRecord, command: Command, rounds: Map<string, number>) {
  if (record.revision !== command.revision || record.revision === Number.MAX_SAFE_INTEGER)
    throw new Error('质量标注已变化，请重新打开后核对。');
  const index = record.entries.findIndex((entry) => entry.target === command.target);
  if (command.type === 'remove') {
    if (index === -1) throw new Error('找不到这份质量标注。');
    record.entries.splice(index, 1);
  } else {
    const { target, rating, reasons, note } = command;
    if (!validReasons(record.document, command)) throw new Error('请检查标注原因。');
    if (target !== 'all' && !rounds.has(target)) throw new Error('无法标注这条回复。');
    const entry = { target, rating, reasons, note };
    const saved = 'range' in command ? { ...entry, ...freezeScope(rounds, command.range) } : entry;
    record.entries[index === -1 ? record.entries.length : index] = saved;
  }
  // 移除最后一条也要推进版本，防止旧窗口用初始版本重新写回。
  record.revision++;
}

function snapshot(record: QualityRecord) {
  return {
    revision: record.revision,
    ratings: [...ratings],
    singleReasons: [...replyReasons(record.document)],
    overallReasons: [...overallReasons],
    entries: record.entries.map((entry) => ({
      target: entry.target,
      rating: entry.rating,
      reasons: entry.reasons,
      note: entry.note,
      ...('range' in entry && { scope: { round: entry.round, replies: entry.range.length } }),
    })),
  };
}

export function createDiscussionQuality(store: Sessions, files: QualityFiles, writing?: WritingRounds) {
  const serialize = createQualityQueue();

  async function apply(discussion: ReturnType<typeof checked>, raw: unknown, command?: Command) {
    const record = discussion.load(raw);
    if (command) {
      changeEntry(record, command, discussion.rounds);
      await files.write(record);
    }
    return snapshot(record);
  }

  // 写作不经过阅读讨论锁。同一作品的读取、版本检查和落盘必须在一个队列内。
  function accessWriting(work: string, rounds: WritingRounds, command?: Command) {
    const session = writingPrefix + work;
    return serialize(session, async () => {
      const raw = await files.read(session);
      return apply(checkedWriting(session, rounds), raw, command);
    });
  }

  async function access(input: unknown, command?: Command) {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) throw new Error('无效的讨论标识。');
    const owner = parsed.data;
    if ('highlight' in owner) {
      return store.withSession(owner.highlight, async (raw) => {
        if (!sessionSchema.safeParse(raw).data?.highlight) throw Error('请打开对应的划线讨论。');
        return apply(checkedDiscussion(raw, owner.highlight), await files.read(owner.highlight), command);
      });
    }
    if ('work' in owner) {
      if (!writing) throw new Error('本机写作暂不可用。');
      return accessWriting(owner.work, writing, command);
    }
    return store.withSession(owner.session, async (raw) => {
      const discussion = checkedDiscussion(raw, owner.session);
      if (discussion.owner.document !== owner.document) throw new Error('请在对应的讨论中标注。');
      return apply(discussion, await files.read(owner.session), command);
    });
  }
  return {
    read: (owner: unknown) => access(owner),
    async change(owner: unknown, command: unknown) {
      const parsed = commandSchema.safeParse(command);
      if (!parsed.success) throw new Error('请检查标注对象、评价、原因和补充说明。');
      return access(owner, parsed.data);
    },
  };
}
