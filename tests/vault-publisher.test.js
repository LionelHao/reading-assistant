import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blobSha } from '../src/main/github-publisher.js';
import { createVaultPublisher } from '../src/main/infrastructure/vault-publisher.ts';

const root = 'repos/LionelHao/dev-brain';
const head = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const newer = 'c'.repeat(40);
const baseOid = blobSha(Buffer.from('原文'));
const draft = {
  path: '30-Knowledge/笔记.md',
  raw: '\uFEFF---\r\ntitle: 测试\r\n---\r\n第一行\r\n第二行\r\n',
  baseOid,
};
const oid = blobSha(Buffer.from(draft.raw));
const rules = ['AGENTS.md', '50-Atlas/_tags.md', '50-Atlas/_index.md', '30-Knowledge/AGENTS.md'];
const blob = (path, sha) => ({ path, type: 'blob', mode: '100644', sha });
const folder = (path) => ({ path, type: 'tree', mode: '040000', sha: newer });

// Keep a record of every outbound argument, including the write body supplied to gh via stdin.
function fixture(options = {}) {
  const calls = [];
  const writes = [];
  const note = options.draft ?? draft;
  const existing = 'existing' in options ? options.existing : baseOid;
  const latest = options.latest ?? commit;
  const api = async ([endpoint], data) => {
    calls.push({ endpoint, data });
    if (endpoint === root) {
      if (options.offline) throw new Error('private transport error');
      return {
        full_name: 'LionelHao/dev-brain',
        private: true,
        default_branch: 'main',
        permissions: { push: true },
        ...options.repo,
      };
    }
    if (endpoint === root + '/branches/main') {
      return {
        name: 'main',
        protected: false,
        commit: { sha: writes.length ? latest : head },
        ...options.branch,
      };
    }
    if (endpoint === root + '/git/trees/' + (writes.length ? latest : head) + '?recursive=1') {
      const current = writes.length ? (options.verifyOid ?? oid) : existing;
      const tree = [
        ...rules.map((path) => blob(path, blobSha(Buffer.from(path)))),
        ...['30-Knowledge', 'Daily', '00-Inbox', '50-Atlas'].map(folder),
        ...(current === null ? [] : [blob(note.path, current)]),
      ];
      options.mutateTree?.(tree);
      return { truncated: options.truncated ?? false, tree };
    }
    const path = rules.find((key) => endpoint === root + '/contents/' + key + '?ref=' + head);
    if (path) {
      const bytes = Buffer.from(path);
      return {
        type: 'file',
        sha: blobSha(bytes),
        content: options.corruptRules ? 'eA==' : bytes.toString('base64'),
      };
    }
    if (endpoint === 'graphql') {
      writes.push(data);
      if (options.reject) throw Object.assign(new Error('private transport error'), { code: options.reject });
      return { data: { createCommitOnBranch: { commit: { oid: commit } } } };
    }
    if (endpoint === root + '/compare/' + commit + '...' + latest) return { status: options.comparison };
    throw new Error('unexpected endpoint');
  };
  return { ...createVaultPublisher(api), calls, writes };
}

test('知识库只提交已确认的一个文件，保留原始 UTF-8 字节，使用固定分支头并回读', async () => {
  const { publish, calls, writes } = fixture();
  assert.deepEqual(await publish(draft), { commit, oid, unchanged: false });
  assert.equal(writes.length, 1);
  assert.match(writes[0].query, /createCommitOnBranch/u);
  assert.deepEqual(writes[0].variables.input, {
    branch: { repositoryNameWithOwner: 'LionelHao/dev-brain', branchName: 'main' },
    expectedHeadOid: head,
    message: { headline: '阅读助理：保存个人笔记' },
    fileChanges: { additions: [{ path: draft.path, contents: Buffer.from(draft.raw).toString('base64') }] },
  });
  const reads = calls.filter(({ endpoint }) => endpoint !== 'graphql');
  assert(reads.every(({ data, endpoint }) => data === undefined && endpoint.startsWith(root)));
  assert.deepEqual(
    reads.slice(-2).map((c) => c.endpoint),
    [root + '/branches/main', root + '/git/trees/' + commit + '?recursive=1'],
  );
  for (const key of rules)
    assert(reads.some((r) => r.endpoint === root + '/contents/' + key + '?ref=' + head));
});

test('只在可新建路径创建笔记，原件消失或同名内容出现时拒绝覆盖', async () => {
  for (const path of ['Daily/2026-12-21.md', '00-Inbox/随手记.md', draft.path]) {
    const note = { ...draft, path, baseOid: null };
    const creating = fixture({ draft: note, existing: null });
    assert.equal((await creating.publish(note)).unchanged, false);
    assert.equal(creating.writes[0].variables.input.fileChanges.additions[0].path, path);
    const occupied = fixture({ draft: note });
    await assert.rejects(occupied.publish(note), /变化/u);
    assert.equal(occupied.writes.length, 0);
  }
  for (const existing of [null, newer]) {
    const remote = fixture({ existing });
    await assert.rejects(remote.publish(draft), /变化/u);
    assert.equal(remote.writes.length, 0);
  }
});

test('远端已含确认过的内容时不创建空提交，丢失回执后也不会重复写', async () => {
  for (const previous of [null, oid, baseOid]) {
    const { publish, writes } = fixture({ existing: oid });
    assert.deepEqual(await publish({ ...draft, baseOid: previous }), { commit: head, oid, unchanged: true });
    assert.equal(writes.length, 0);
  }
});

test('非法路径、格式、受管文件与越界请求在联网前拒绝', async () => {
  const { publish, calls } = fixture();
  for (const input of [
    { path: '90-Meta/规则.md' },
    { path: 'Daily/2026-02-31.md' },
    { path: '30-Knowledge/../AGENTS.md' },
    { path: '30-Knowledge/\ud800.md' },
    { path: '20-Areas/阅读/书籍/书/资料.md' },
    { path: '10-Projects/a/a.md', baseOid: null },
    { path: '30-Knowledge/主题/笔记.md', baseOid: null },
    { baseOid: 'bad' },
    { raw: '\ud800' },
    { raw: '\0' },
    { raw: '大'.repeat(800000) },
    { branch: 'other' },
  ])
    await assert.rejects(publish({ ...draft, ...input }));
  assert.equal(calls.length, 0);
});

test('无法核实身份、权限、规则、目录和文件类型就不发送笔记', async () => {
  for (const opts of [
    { repo: { private: false } },
    { repo: { default_branch: 'other' } },
    { repo: { full_name: 'other/dev-brain' } },
    { repo: { permissions: { push: false } } },
    { branch: { protected: true } },
    { branch: { protected: null } },
    { branch: { commit: { sha: 'bad' } } },
    { branch: { name: 'other' } },
    { truncated: true },
    { corruptRules: true },
    { mutateTree: (tree) => tree.pop() },
    {
      mutateTree: (tree) =>
        tree.splice(
          tree.findIndex((entry) => entry.path === '30-Knowledge'),
          1,
        ),
    },
    { mutateTree: (tree) => tree.push(blob('30-knowledge/笔记.md', baseOid)) },
    { mutateTree: (tree) => tree.push(folder('30-knowledge')) },
    { mutateTree: (tree) => Object.assign(tree.at(-1), { mode: '120000' }) },
    {
      mutateTree: (tree) =>
        Object.assign(
          tree.find((row) => row.path === '30-Knowledge'),
          { mode: '120000', type: 'blob' },
        ),
    },
    { mutateTree: (tree) => Object.assign(tree.at(-1), { mode: '160000', type: 'commit' }) },
  ]) {
    const { publish, calls } = fixture(opts);
    await assert.rejects(publish(draft));
    assert(calls.every(({ endpoint, data }) => endpoint !== 'graphql' && data === undefined));
  }
});

test('断网和并发失败不暴露原始错误，不自动重发', async () => {
  for (const [reject, expected] of [
    ['STALE_HEAD', /变化/u],
    ['BRANCH_PROTECTED', /保护/u],
    ['ETIMEDOUT', /无法确认/u],
    [null, /网络/u],
  ]) {
    const { publish, writes } = fixture({ reject, offline: !reject });
    await assert.rejects(publish(draft), (error) => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /private transport error/u);
      return true;
    });
    assert.equal(writes.length, reject ? 1 : 0);
  }
});

test('主分支已前进时核实可达性和文件内容，分叉或内容更改均无法标为完成', async () => {
  const advanced = fixture({ latest: newer, comparison: 'ahead' });
  assert.deepEqual(await advanced.publish(draft), { commit, oid, unchanged: false });
  for (const opts of [
    { latest: newer, comparison: 'diverged' },
    { latest: newer, comparison: 'ahead', verifyOid: baseOid },
    { verifyOid: baseOid },
  ]) {
    const { publish, writes } = fixture(opts);
    await assert.rejects(publish(draft), /无法确认/u);
    assert.equal(writes.length, 1);
  }
});
