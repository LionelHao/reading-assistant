import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const oid = z.string().regex(/^[a-f0-9]{40}$/u);
const job = z.strictObject({
  jobId: z.uuid(),
  version: z.int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
});
const verification = z.strictObject({ oid, commit: oid });
const state = z.strictObject({
  id: z.uuid(),
  folder: z.string().regex(/^[\p{L}\p{N} _-]{1,48}-[0-9a-f]{8}$/u),
  receipts: z.array(job.extend(verification.shape)),
  pending: job.extend({ attempted: z.boolean() }).nullable(),
});
export type WritingPublicationState = z.infer<typeof state>;
type Final = { id: string; version: number; title: string; body: string; phase: string };
type Mode = 'create' | 'retry' | 'verify';

export interface WritingPublisher {
  publishWriting(input: {
    id: string;
    folder: string;
    content: string;
    previous: string[];
    mode: Mode;
    allowed: () => boolean;
    beforeCommit: () => void;
  }): Promise<unknown>;
}

interface Options {
  read(id: string): Final;
  load(id: string): unknown;
  save(id: string, value: WritingPublicationState): void;
  published(id: string, version: number): void;
  publisher: WritingPublisher;
}

function folderFor(title: string, id: string) {
  const safe = title
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} _-]+/gu, '-')
    .trim();
  return (Array.from(safe).slice(0, 48).join('') || '作品') + '-' + id.slice(0, 8).toLowerCase();
}

/** Both the preview and the adapter derive both targets. No caller can supply an arbitrary path. */
export function writingPaths(id: string, folder: string, edition: number) {
  if (
    !state.shape.id.safeParse(id).success ||
    !state.shape.folder.safeParse(folder).success ||
    !folder.endsWith('-' + id.slice(0, 8).toLowerCase()) ||
    !Number.isSafeInteger(edition) ||
    edition < 1
  )
    throw Error('作品发布路径无效。');
  const base = '20-Areas/个人作品/' + folder;
  return {
    path: base + '/正文.md',
    historyPath: base + '/历史版本/v' + String(edition).padStart(3, '0') + '.md',
  };
}

function markdown(work: Final, id: string, version: number) {
  if (work.id !== id || work.version !== version || work.phase !== 'final')
    throw Error('定稿已变化，请重新核对。');
  if (!work.title.trim() || /[\r\n]/u.test(work.title) || !work.body.trim())
    throw Error('请先补全定稿的单行标题和正文。');
  return '# ' + work.title + '\n\n' + work.body + (work.body.endsWith('\n') ? '' : '\n');
}

export function createWritingPublication({ read, load, save, published, publisher }: Options) {
  let closed = false,
    publishing = false;
  let ticket: ReturnType<typeof prepare> | undefined;

  function stored(id: string) {
    const value = load(id);
    if (value === null) return null;
    const parsed = state.safeParse(value);
    if (!parsed.success || parsed.data.id !== id) throw Error('本机发布记录无法核对，已停止发布。');
    const { receipts, pending } = parsed.data;
    if (
      receipts.some((r, i) => i && r.version <= receipts[i - 1].version) ||
      (pending && pending.version <= (receipts.at(-1)?.version ?? 0))
    )
      throw Error('发布记录的版本顺序无效。');
    return parsed.data;
  }

  function prepare(id: string, version: number) {
    if (
      closed ||
      publishing ||
      !z.uuid().safeParse(id).success ||
      !Number.isSafeInteger(version) ||
      version < 1
    )
      throw Error('暂时无法预览该定稿。');
    const work = read(id);
    const content = markdown(work, id, version);
    const digest = createHash('sha256').update(content).digest('hex');
    const before = stored(id);
    const record = before ?? { id, folder: folderFor(work.title, id), receipts: [], pending: null };
    const last = record.receipts.at(-1);
    const saved = record.pending ?? last;
    if (saved && (saved.version > version || (saved.version === version && saved.digest !== digest)))
      throw Error('定稿与已核对的版本不符，请检查版本。');
    const folder = !last && !record.pending?.attempted ? folderFor(work.title, id) : record.folder;
    // A crash after storing a receipt but before updating the work only needs verification.
    const mode: Mode =
      last?.version === version
        ? 'verify'
        : record.pending?.version === version && record.pending.attempted
          ? 'retry'
          : 'create';
    const jobId = saved?.version === version ? saved.jobId : randomUUID();
    const task = { jobId, version, digest };
    const edition = record.receipts.length + (mode === 'verify' ? 0 : 1);
    const preview = { token: randomUUID(), ...writingPaths(id, folder, edition), content, edition };
    return { before, record: { ...record, folder }, mode, task, preview, expires: Date.now() + 300_000 };
  }

  function preview(id: string, version: number) {
    ticket = prepare(id, version);
    return { ...ticket.preview };
  }

  function cancel(token: string) {
    if (ticket?.preview.token === token) ticket = undefined;
  }

  async function publish(token: string) {
    if (!ticket || token !== ticket.preview.token || closed || publishing || ticket.expires <= Date.now())
      throw Error('发布预览已失效，请重新核对。');
    const { before, record, mode, task, preview, expires } = ticket;
    ticket = undefined;
    const { id, folder, receipts } = record;
    const sameFinal = () => markdown(read(id), id, task.version) === preview.content;
    if (!sameFinal() || !isDeepStrictEqual(before, stored(id)))
      throw Error('定稿或发布记录已变化，请重新核对。');
    publishing = true;
    try {
      // Persist the job, never the preview token. Restarting still requires explicit approval.
      let active = mode === 'create' ? { ...record, pending: { ...task, attempted: false } } : record;
      if (mode === 'create') save(id, active);
      const current = () => !closed && isDeepStrictEqual(active, stored(id));
      const allowed = () => Date.now() < expires && current() && sameFinal();
      const result = verification.safeParse(
        await publisher.publishWriting({
          id,
          folder,
          content: preview.content,
          mode,
          previous: receipts.slice(0, preview.edition - 1).map((receipt) => receipt.oid),
          allowed,
          beforeCommit() {
            if (!allowed() || mode === 'verify') throw Error('发布记录已变化，请重新核对。');
            // Only a job that reached its write step can recover a lost remote receipt.
            active = { ...record, pending: { ...task, attempted: true } };
            save(id, active);
          },
        }),
      );
      if (!result.success || !current() || (mode !== 'verify' && !active.pending?.attempted))
        throw Error('未能核对发布回执，请重新预览并确认。');
      if (mode === 'verify') {
        if (receipts.at(-1)?.oid !== result.data.oid) throw Error('远端内容与发布回执不一致。');
      } else {
        save(id, { id, folder, receipts: [...receipts, { ...task, ...result.data }], pending: null });
      }
      if (!sameFinal()) throw Error('已收到旧版回执，当前定稿已变化。');
      published(id, task.version);
    } finally {
      publishing = false;
    }
  }

  return {
    preview,
    publish,
    cancel,
    close() {
      closed = true;
      ticket = undefined;
    },
  };
}
