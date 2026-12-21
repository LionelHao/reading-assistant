import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, mkdtempSync, mkdirSync, writeFileSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { blobSha } from '../src/main/github-publisher.js';
import { createVaultWorkspace } from '../src/main/application/vault-workspace.ts';
import { createVaultSource } from '../src/main/infrastructure/vault-source.ts';
import { vaultDrafts } from '../src/main/infrastructure/vault-drafts.ts';
import { vaultActions } from '../src/main/ipc/vault.js';

const frame = 'reader';
const quick = '00-Inbox/随手记.md';
const body = '# 随手记\r\n\r\n## 待整理\r\n\r\n- 原文\r\n## 已整理\r\n旧内容';
const oid = blobSha(Buffer.from(body));
const note = { kind: 'quick', path: quick, title: '随手记', baseOid: oid, text: '一条记录\n带 [[链接]]' };
const daily = {
  kind: 'daily',
  path: 'Daily/2026-12-21.md',
  title: '2026-12-21',
  baseOid: null,
  text: '## 今天\n日记',
};
const fresh = { kind: 'new', path: '', title: '阅读习惯', text: '从一个问题开始', baseOid: null };
function fixture(overrides = {}) {
  let draft = null,
    clock = 0;
  const calls = [];
  const ports = {
    now: () => new Date(2026, 11, 21, 14, 30, clock),
    token: () => String(++clock),
    read: async () => ({
      files: [{ path: quick, raw: body, oid }],
      paths: [quick],
      otherCount: 0,
      sha: 'a'.repeat(40),
      status: '就绪',
    }),
    checkText: (s) => {
      if (s.includes('禁止保存')) throw Error('受保护内容');
    },
    drafts: {
      read: () => draft,
      write: (value) => {
        draft = value;
      },
    },
    publish: async (change) => {
      calls.push(change);
      return { commit: 'b'.repeat(40), oid: blobSha(Buffer.from(change.raw)), unchanged: false };
    },
    refresh: () => {},
    ...overrides,
  };
  return {
    app: createVaultWorkspace(ports),
    calls,
    advance: () => {
      clock += 1000;
    },
    get draft() {
      return ports.drafts.read();
    },
  };
}

test('随手记按原格式追加，预览绑定调用窗口且仅能写入一次', async () => {
  const f = fixture(),
    { app } = f;
  await app.open(frame);
  const { token, raw } = app.preview(frame, note);
  assert.equal(
    raw,
    body.replace('## 已整理', '- 2026-12-21 14:30 一条记录\r\n  带 [[链接]]\r\n\r\n## 已整理'),
  );
  assert.equal(f.calls.length, 0);
  await assert.rejects(app.publish('other', token));
  const publishing = app.publish(frame, token);
  assert.throws(() => app.draft(frame, null));
  await publishing;
  assert.equal(f.draft, null);
  await assert.rejects(app.publish(frame, token));
  assert.deepEqual(f.calls, [{ path: quick, baseOid: oid, raw }]);
});

test('拒绝错误路径、空预览及冲突，不覆盖草稿，修改和超时均撤销原确认', async () => {
  const f = fixture(),
    { app } = f;
  await app.open(frame);
  app.draft(frame, note);
  for (const bad of [
    null,
    { ...fresh, title: '../escape' },
    { ...daily, path: 'Daily/2026-02-31.md' },
    { ...note, path: '90-Meta/规则.md' },
    { ...note, baseOid: '1'.repeat(40) },
    { ...note, text: '禁止保存' },
    { ...note, other: 1 },
  ]) {
    const { token } = app.preview(frame, note);
    assert.throws(() => app.preview(frame, bad));
    assert.deepEqual(f.draft, note);
    await assert.rejects(app.publish(frame, token));
  }
  const old = app.preview(frame, note);
  app.draft(frame, { ...note, text: '更新' });
  await assert.rejects(app.publish(frame, old.token));
  const next = app.preview(frame, note);
  f.advance();
  await assert.rejects(app.publish(frame, next.token));
  assert.equal(f.calls.length, 0);
});

test('新建按标题生成受限路径，日记保持模板，编辑不丢原始换行，不重发失败提交', async () => {
  let count = 0;
  const f = fixture({
    publish: async () => {
      count++;
      throw Error('冲突');
    },
  });
  const { app } = f;
  await app.open(frame);
  const created = app.preview(frame, fresh);
  assert.equal(created.path, '30-Knowledge/阅读习惯.md');
  assert.match(created.raw, /created: "2026-12-21"[\s\S]*# 阅读习惯/u);
  app.draft(frame, null);
  const day = app.preview(frame, daily);
  assert.equal(day.raw, daily.text);
  await assert.rejects(app.publish(frame, day.token), /冲突/u);
  await assert.rejects(app.publish(frame, day.token));
  assert.equal(count, 1);
  assert.deepEqual((await app.open(frame)).draft, daily);
  app.draft(frame, null);
  const edit = app.preview(frame, { ...note, kind: 'edit', text: body.replaceAll('\r\n', '\n') + '\n新行' });
  assert.equal(edit.raw, body + '\r\n新行');
});

test('本机草稿重开可恢复，异常草稿保护原文件，IPC 拒绝非主框架和多余参数', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'reading-vault-draft-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const drafts = vaultDrafts(home);
  const app = fixture({ drafts }).app;
  const actions = vaultActions(app);
  const mainFrame = { processId: 1, routingId: 2 };
  const event = { sender: { mainFrame, id: 1 }, senderFrame: mainFrame };
  assert.throws(() => actions['vault:open']({ ...event, senderFrame: {} }));
  assert.throws(() => actions['vault:open'](event, true));
  await actions['vault:open'](event);
  actions['vault:draft'](event, daily);
  assert.equal(statSync(join(home, 'vault', 'draft.json')).mode & 0o777, 0o600);
  const reopened = fixture({ drafts }).app;
  assert.deepEqual((await reopened.open(frame)).draft, daily);
  drafts.write({ other: 1 });
  const data = await reopened.open(frame);
  assert.equal(data.locked, true);
  assert.throws(() => reopened.draft(frame, null));
  assert.deepEqual(drafts.read(), { other: 1 });
});

test('只读 Git 对象，避开工作树、符号链接、异常文件及撤回归档，按新树刷新', async (t) => {
  const mirror = mkdtempSync(join(tmpdir(), 'reading-vault-git-'));
  t.after(() => rmSync(mirror, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', mirror, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/LionelHao/dev-brain.git');
  mkdirSync(join(mirror, '00-Inbox'));
  writeFileSync(join(mirror, quick), body);
  writeFileSync(join(mirror, '撤回.md'), '撤回内容');
  writeFileSync(join(mirror, '异常.md'), Buffer.from([0, 255]));
  writeFileSync(join(mirror, '保护.md'), '禁止保存');
  symlinkSync(quick, join(mirror, '跳转.md'));
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '-qm',
    'fixture',
  );
  writeFileSync(join(mirror, quick), '本机未提交');
  const base = {
    mirror,
    removed: async () => false,
    withdrawnPaths: () => ['撤回.md'],
    checkText: (text) => {
      if (text.includes('禁止保存')) throw Error('凭据');
    },
  };
  const offline = () => Promise.reject(Error('offline'));
  const local = await createVaultSource({ ...base, api: offline })();
  assert.match(local.status, /离线/u);
  assert.deepEqual(local.files, [{ path: quick, oid, raw: body }]);
  const metadata = { full_name: 'LionelHao/dev-brain', private: true, default_branch: 'main' };
  await assert.rejects(
    createVaultSource({
      ...base,
      api: async ([url]) => (url.endsWith('dev-brain') ? { ...metadata, private: false } : offline()),
    })(),
    /私有库/u,
  );
  const newOid = blobSha(Buffer.from(daily.text));
  const api = async ([url]) => {
    if (url.endsWith('dev-brain')) return metadata;
    if (url.endsWith('/heads/main')) return { object: { sha: 'a'.repeat(40) } };
    if (url.endsWith('?recursive=1'))
      return {
        truncated: false,
        tree: [
          {
            type: 'blob',
            mode: '100644',
            sha: newOid,
            path: daily.path,
            size: Buffer.byteLength(daily.text),
          },
        ],
      };
    if (url.endsWith(newOid))
      return { sha: newOid, encoding: 'base64', content: Buffer.from(daily.text).toString('base64') };
    throw Error('unexpected');
  };
  const fresh = await createVaultSource({ ...base, api })();
  assert.deepEqual(fresh.files, [{ path: daily.path, oid: newOid, raw: daily.text }]);
  assert.equal(git('status', '--porcelain').split('\n').length, 1);
});
