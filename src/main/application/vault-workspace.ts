import { z } from 'zod';
import { editableVaultPath, vaultCatalog, type VaultRow } from '../domain/vault-catalog.ts';

const draftSchema = z.strictObject({
  kind: z.enum(['edit', 'daily', 'quick', 'new']),
  path: z.string().max(1024),
  title: z.string().max(1024),
  baseOid: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .nullable(),
  text: z.string().max(2097152),
});
type Draft = z.infer<typeof draftSchema>;
type Change = { path: string; raw: string; baseOid: string | null };
type Ports = {
  read: () => Promise<{
    files: { path: string; raw: string; oid: string }[];
    paths: string[];
    otherCount: number;
    sha: string;
    status: string;
  }>;
  drafts: { read: () => unknown; write: (draft: Draft | null) => void };
  checkText: (text: string) => void;
  publish: (change: Change) => Promise<{ commit: string; oid: string; unchanged: boolean }>;
  refresh: () => void;
  token: () => string;
  now: () => Date;
};
const quick = '00-Inbox/随手记.md';
const pad = (n: number) => String(n).padStart(2, '0');
const day = (d: Date) => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
const comparable = (s: string) => s.normalize('NFC').toLowerCase();
const normalize = (s: string) => s.replace(/\r\n?/gu, '\n');

function parse(value: unknown): Draft {
  const input = draftSchema.safeParse(value);
  if (!input.success) throw new Error('草稿格式异常或内容过长。');
  const draft = input.data;
  const { path, baseOid, kind } = draft;
  if (
    (kind === 'new' ? path !== '' || baseOid !== null : !editableVaultPath(path)) ||
    (kind === 'edit' && !baseOid) ||
    (kind === 'quick' && path !== quick) ||
    (kind === 'daily' && (!path.startsWith('Daily/') || baseOid !== null))
  )
    throw new Error('请核对笔记位置和编辑类型。');
  return draft;
}

// Preserve all existing bytes outside the selected section, including following headings.
function appendQuick(raw: string, text: string, now: Date) {
  const newline = raw.includes('\r\n') ? '\r\n' : '\n';
  const stamp = day(now) + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
  const item =
    '- ' +
    stamp +
    ' ' +
    normalize(text)
      .trim()
      .replaceAll('\n', newline + '  ') +
    newline;
  let inSection = false;
  let end = raw.length;
  let fence = '';
  for (const match of raw.matchAll(/^[^\r\n]+/gmu)) {
    const line = match[0];
    if (fence) {
      if (line.trim().startsWith(fence) && !line.trim().slice(fence.length).replaceAll(fence[0], ''))
        fence = '';
      continue;
    }
    const code = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
    if (code) {
      fence = code[1];
      continue;
    }
    if (/^ {0,3}#{1,2}\s/u.test(line)) {
      if (inSection) {
        end = match.index;
        break;
      }
      inSection = line.trim() === '## 待整理';
    }
  }
  let before = raw.slice(0, end);
  if (before && !before.endsWith('\n')) before += newline;
  if (!inSection)
    before += (before ? newline : '# 随手记' + newline + newline) + '## 待整理' + newline + newline;
  return before + item + (end < raw.length ? newline : '') + raw.slice(end);
}

function buildChange(draft: Draft, rows: VaultRow[], now: Date): Change {
  const { text, kind, baseOid } = draft;
  if (!text.trim() || text.includes('\0')) throw new Error('请先填写有效的笔记内容。');
  let path = draft.path;
  const title = draft.title.trim().normalize('NFC');
  if (kind === 'new') {
    if (!title || title.includes('/') || /\.md$/iu.test(title) || [...title].length > 78)
      throw new Error('请输入简短的笔记标题，不要包含路径或扩展名。');
    path = '30-Knowledge/' + title + '.md';
    if (
      rows.some((r) =>
        [r.title, r.path.split('/').at(-1)?.slice(0, -3) ?? ''].some(
          (s) => comparable(s) === comparable(title),
        ),
      )
    )
      throw new Error('知识库已有同名笔记，请换一个标题。');
  }
  if (!editableVaultPath(path)) throw new Error('该位置只读或标题包含不支持的字符。');
  const row = rows.find((r) => comparable(r.path) === comparable(path));
  if ((row?.oid ?? null) !== baseOid || row?.readOnly || (row && row.path !== path))
    throw new Error('原文已变化，草稿仍保留。请核对最新笔记后再编辑。');
  const old = row?.raw ?? '';
  let raw = normalize(text);
  if (kind === 'quick') raw = appendQuick(old, text, now);
  else if (kind === 'new') {
    const date = day(now);
    raw =
      '---\ntype: note\ntitle: ' +
      JSON.stringify(title) +
      '\ncreated: "' +
      date +
      '"\nupdated: "' +
      date +
      '"\n---\n\n# ' +
      title +
      '\n\n' +
      raw +
      (raw.endsWith('\n') ? '' : '\n');
  } else if (normalize(old) === raw) raw = old;
  else if (old.includes('\r\n')) raw = raw.replaceAll('\n', '\r\n');
  if (new TextEncoder().encode(raw).length > 2097152) throw new Error('笔记超过 2 MiB，未提交。');
  return { path, baseOid, raw };
}

export function createVaultWorkspace(ports: Ports) {
  let owner: string | undefined;
  let verified = false;
  let commit = '';
  let rows: VaultRow[] = [];
  let busy = false;
  let locked = false;
  let savedDraft: Draft | null = null;
  let preview: { token: string; change: Change; expires: number } | undefined;
  function checkOwner(id: string) {
    if (busy) throw new Error('正在核对知识库，请稍后重试。');
    if (id !== owner) throw new Error('请重新打开个人知识库。');
  }
  function write(id: string, value: unknown) {
    checkOwner(id);
    preview = undefined;
    if (locked) throw new Error('原有草稿无法读取。已保护原文件，暂停新的编辑。');
    const draft = value === null ? null : parse(value);
    if (
      savedDraft &&
      draft &&
      (savedDraft.kind !== draft.kind ||
        savedDraft.path !== draft.path ||
        savedDraft.baseOid !== draft.baseOid)
    )
      throw new Error('请先处理当前草稿。');
    if (draft) ports.checkText(draft.title + '\n' + draft.text);
    ports.drafts.write(draft);
    savedDraft = draft;
  }
  return {
    // Only consult the already opened catalogue. Marking never opens the vault over the network.
    noteForHighlight(path: string) {
      const row = !busy && verified && rows.find((r) => r.path === path);
      if (row) return { ...row, sha: commit };
    },
    async open(id: string) {
      if (busy) throw new Error('正在核对知识库，请稍后重试。');
      verified = false;
      busy = true;
      preview = undefined;
      try {
        const { files, paths, status, sha, otherCount } = await ports.read();
        const result = vaultCatalog(files, paths);
        let draft: Draft | null = null;
        locked = false;
        try {
          const saved = ports.drafts.read();
          draft = saved === null ? null : parse(saved);
          if (draft) ports.checkText(draft.title + '\n' + draft.text);
        } catch {
          draft = null;
          locked = true;
        }
        savedDraft = draft;
        rows = result.rows;
        commit = sha;
        verified = true;
        owner = id;
        return {
          ...result,
          today: day(ports.now()),
          sha,
          status: locked ? status + ' · 本机草稿异常，暂时只读' : status,
          otherCount,
          locked,
          draft,
        };
      } finally {
        busy = false;
      }
    },
    draft(id: string, value: unknown) {
      write(id, value);
    },
    preview(id: string, value: unknown) {
      checkOwner(id);
      preview = undefined;
      const draft = parse(value);
      const now = ports.now();
      const change = buildChange(draft, rows, now);
      ports.checkText(change.path + '\n' + change.raw);
      write(id, draft);
      const token = ports.token();
      preview = { token, change, expires: now.getTime() + 15 * 60_000 };
      return { token, path: change.path, raw: change.raw };
    },
    async publish(id: string, token: unknown) {
      checkOwner(id);
      if (!preview || preview.token !== token || preview.expires < ports.now().getTime())
        throw new Error('预览已变更或过期，请重新核对后保存。');
      const { change } = preview;
      preview = undefined;
      busy = true;
      try {
        const result = await ports.publish(change);
        if (!result.unchanged) verified = false;
        let message =
          (result.unchanged ? '远端已是相同内容' : '已写入私人库') +
          ' · ' +
          result.commit.slice(0, 8) +
          ' · 检索索引等待同步';
        try {
          ports.drafts.write(null);
          savedDraft = null;
        } catch {
          message += '。本机草稿未清空，请核对后放弃旧草稿。';
        }
        ports.refresh();
        return { ...result, path: change.path, message };
      } finally {
        busy = false;
      }
    },
  };
}
