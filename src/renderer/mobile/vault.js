import * as z from 'zod/mini';
import { mountVault } from '../vault/workspace.js';
import { installPickers } from './choices.js';

const oid = z.string().check(z.regex(/^[0-9a-f]{40}$/u));
const text = z.string();
const links = z.array(z.int().check(z.nonnegative()));
const entry = { path: text, title: text, links, incoming: links };
const catalog = z.strictObject({
  sha: oid,
  status: text,
  today: z.iso.date(),
  template: text,
  otherCount: z.int().check(z.nonnegative()),
  locked: z.boolean(),
  draft: z.nullable(
    z.strictObject({
      kind: z.enum(['edit', 'daily', 'quick', 'new']),
      path: text,
      title: text,
      baseOid: z.nullable(oid),
      text,
    }),
  ),
  rows: z
    .array(
      z.strictObject({
        ...entry,
        type: z.int().check(z.gte(0), z.lte(7)),
        sub: text,
        date: z.union([z.literal(''), z.iso.date()]),
        oid,
        raw: text,
        body: text,
        readOnly: z.boolean(),
      }),
    )
    .check(z.maxLength(5000)),
  attachments: z.array(z.strictObject({ ...entry, type: z.literal(8) })),
});
const preview = z.strictObject({ token: z.uuid(), path: text, raw: text.check(z.minLength(1)) });
const receipt = z.strictObject({ path: text, message: text, commit: oid, oid, unchanged: z.boolean() });

// Reject incomplete responses before displaying a partial catalog, a confirmation or a success message.
function remoteVault(api) {
  let pending;
  return {
    async vaultOpen() {
      pending = null;
      const parsed = catalog.safeParse(await api.vaultOpen());
      if (!parsed.success) throw Error('无法核对知识库，请重试。');
      const { rows, attachments } = parsed.data;
      const outside = (id) => id >= rows.length;
      for (const item of [...rows, ...attachments]) {
        if (item.incoming.some(outside) || item.links.some(outside)) throw Error('笔记关系不完整，请重试。');
      }
      return parsed.data;
    },
    async vaultDraft(draft) {
      pending = null;
      if ((await api.vaultDraft(draft)) !== null) throw Error('未能核实 Mac 上的草稿，请重试。');
    },
    async vaultPreview(draft) {
      pending = null;
      const result = preview.safeParse(await api.vaultPreview(draft));
      const expected =
        draft.kind === 'new' ? '30-Knowledge/' + draft.title.trim().normalize('NFC') + '.md' : draft.path;
      if (!result.success || result.data.path !== expected) throw Error('未能核对写入目标，请重新预览。');
      pending = result.data;
      return pending;
    },
    async vaultPublish(token) {
      const target = pending;
      pending = null;
      if (!target || target.token !== token) throw Error('请重新预览并确认目标。');
      const result = receipt.safeParse(await api.vaultPublish(token));
      if (!result.success || result.data.path !== target.path)
        throw Error('未能核实写入结果，请先核对私人库。');
      return result.data;
    },
  };
}

// Keep history reachable on the directory and related panes, too. Move the
// existing controls so shared navigation still owns their state and actions.
function arrangeVault(root) {
  const footer = root.querySelector('.status');
  if (!footer) return;
  const history = root.querySelectorAll('.bar :is([data-a="back"], [data-a="forward"])');
  if (history.length) footer.prepend(...history);
  const index = root.querySelector('.bar [data-a^="open:"]');
  const catalog = root.querySelector('.tbl:has(.entries)');
  if (index && catalog) catalog.prepend(index);
}

export function openVault(api, exit, feedback) {
  const root = document.createElement('div');
  root.id = 'vaultWorkspace';
  root.dataset.touch = 'true';
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', '个人知识库');
  document.getElementById('mobile-root').replaceChildren(root);

  let leaving = false;
  const workspace = mountVault(root, remoteVault(api), async () => {
    if (leaving) return;
    leaving = true;
    try {
      await workspace.flush();
    } catch (error) {
      leaving = false;
      feedback(error.message);
      return;
    }
    disconnect();
    workspace.destroy();
    root.remove();
    exit();
  });
  const disconnect = installPickers(
    root.querySelector('.vault-window'),
    [
      {
        selector: '.pane-switch',
        label: '面板与工具',
        destinations: '.topline nav button:not([data-a="quick"])',
      },
      { selector: '.topline nav', label: '前往', commands: ':scope > button:not([data-a="quick"])' },
      { selector: '.tbl > .chips', label: '全部目录' },
      { selector: '.line-tabs', label: '关联方式' },
      { selector: '.legend', label: '图谱分类' },
    ],
    arrangeVault,
  );
  return workspace.ready;
}
