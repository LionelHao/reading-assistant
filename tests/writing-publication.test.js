import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createWritingPublication } from '../src/main/application/writing-publication.ts';
import { blobSha, createGitHubPublisher } from '../src/main/github-publisher.js';
import { allowedNote, canReadTurn } from '../src/main/domain/companion-context.ts';

function fixture() {
  const work = {
    id: randomUUID(),
    title: '海边',
    version: 7,
    body: '第一行。\n\n**第二行。**',
    phase: 'final',
    turns: ['未公开的讨论'],
    materials: ['未公开的素材'],
    revisions: ['未公开的草稿'],
  };
  const repository = 'example/synthetic-only';
  const root = 'repos/' + repository;
  const files = new Map(),
    writes = [],
    calls = [];
  let head = 'a'.repeat(40),
    value = null;
  const remote = { private: true, protected: false };
  async function api(args, body) {
    const [path] = args;
    calls.push(path);
    if (path === root)
      return {
        full_name: repository,
        private: remote.private,
        default_branch: 'main',
        permissions: { push: true },
      };
    if (path === root + '/branches/main') return { commit: { sha: head }, protected: remote.protected };
    if (path === root + '/git/trees/' + head + '?recursive=1') {
      remote.onRead?.();
      const tree = [...files].map(([path, sha]) => ({ path, sha, type: 'blob' }));
      return { tree: remote.incomplete ? tree.slice(1) : tree, truncated: false };
    }
    if (
      path === root + '/contents/AGENTS.md?ref=' + head ||
      path === root + '/contents/50-Atlas/_tags.md?ref=' + head
    )
      return { sha: 'c'.repeat(40) };
    assert.equal(path, 'graphql');
    const { fileChanges, expectedHeadOid, branch } = body.variables.input;
    assert.equal(expectedHeadOid, head);
    assert.deepEqual(branch, { repositoryNameWithOwner: repository, branchName: 'main' });
    assert.equal(fileChanges.additions.length, 2);
    assert.ok(!fileChanges.deletions);
    assert.ok(value.pending.attempted);
    if (remote.stale) throw Object.assign(Error('分支版本变化'), { code: 'STALE_HEAD' });
    writes.push(
      fileChanges.additions.map((file) => {
        const bytes = Buffer.from(file.contents, 'base64');
        files.set(file.path, blobSha(bytes));
        return { path: file.path, content: bytes.toString('utf8') };
      }),
    );
    head = String(writes.length).padStart(40, '0');
    remote.onCommit?.();
    return { data: { createCommitOnBranch: { commit: { oid: head } } } };
  }
  const publisher = createGitHubPublisher({ api, repository });
  const options = {
    read(id) {
      assert.equal(id, work.id);
      return work;
    },
    load(id) {
      assert.equal(id, work.id);
      return structuredClone(value);
    },
    save(id, state) {
      assert.equal(id, work.id);
      value = JSON.parse(JSON.stringify(state));
    },
    published(id, version) {
      assert.equal(id, work.id);
      assert.equal(version, work.version);
      assert.equal(work.phase, 'final');
      assert.equal(value.receipts.at(-1).version, version);
      work.phase = 'published';
    },
    publisher,
  };
  const start = () => createWritingPublication(options);
  return { work, remote, writes, calls, files, start, options, service: start(), state: () => value };
}

test('066 AC-1 只预览同一作品的定稿。取消、换版、改动、关闭后都不能发送', async () => {
  const { service, work, state, calls } = fixture();
  const { id, version } = work;
  assert.throws(() => service.preview(id, version - 1));
  assert.throws(() => service.preview('错误的 ID', version));
  work.phase = 'draft';
  assert.throws(() => service.preview(id, version));
  work.phase = 'final';
  const first = service.preview(id, version);
  service.cancel(first.token);
  await assert.rejects(service.publish(first.token));
  const old = service.preview(id, version);
  const next = service.preview(id, version);
  await assert.rejects(service.publish(old.token));
  work.body += '修改';
  await assert.rejects(service.publish(next.token));
  const edited = service.preview(id, version);
  work.version++;
  await assert.rejects(service.publish(edited.token));
  const last = service.preview(id, work.version);
  service.close();
  await assert.rejects(service.publish(last.token));
  assert.equal(state(), null);
  assert.deepEqual(calls, []);
});

test('066 AC-1/2 只原子提交两份预览内容，重新定稿沿用首版路径和不可变历史', async () => {
  const { service, work, state, writes, files, start } = fixture();
  const { id, version } = work;
  const first = service.preview(id, version);
  const base = '20-Areas/个人作品/海边-' + id.slice(0, 8);
  assert.deepEqual(first, {
    token: first.token,
    path: base + '/正文.md',
    historyPath: base + '/历史版本/v001.md',
    content: '# 海边\n\n第一行。\n\n**第二行。**\n',
    edition: 1,
  });
  const sending = service.publish(first.token);
  await assert.rejects(service.publish(first.token));
  await sending;
  assert.equal(work.phase, 'published');
  assert.equal(state().pending, null);
  assert.equal(state().receipts[0].oid, blobSha(Buffer.from(first.content)));
  const firstHash = files.get(first.historyPath);
  service.close();
  Object.assign(work, { title: '新标题', body: '修订内容。\n', version: 12, phase: 'final' });
  const reopened = start();
  const second = reopened.preview(id, 12);
  assert.equal(second.path, first.path);
  assert.equal(second.historyPath, base + '/历史版本/v002.md');
  assert.equal(second.edition, 2);
  assert.equal(second.content, '# 新标题\n\n修订内容。\n');
  await reopened.publish(second.token);
  assert.deepEqual(
    writes,
    [first, second].map(({ path, historyPath, content }) => [
      { path, content },
      { path: historyPath, content },
    ]),
  );
  assert.equal(files.get(first.historyPath), firstHash);
  assert.deepEqual(
    state().receipts.map((r) => r.version),
    [7, 12],
  );
  assert.doesNotMatch(JSON.stringify(state()), /未公开|第二行|修订内容|token/u);
});

test('066 AC-1 目录由首次标题与短 ID 派生，拒绝伪造路径和疑似凭据', async () => {
  const { work, service, calls, options } = fixture();
  work.title = '../目录/子项\\标记';
  const plan = service.preview(work.id, work.version);
  assert.match(plan.path, /^20-Areas\/个人作品\/[^./\\]+-[a-f0-9]{8}\/正文\.md$/u);
  await assert.rejects(
    options.publisher.publishWriting({
      id: work.id,
      folder: '../10-Projects/项目',
      content: plan.content,
      previous: [],
      mode: 'create',
      allowed: () => true,
      beforeCommit: () => assert.fail(),
    }),
    /路径/u,
  );
  work.body = 'MODEL_API_KEY=abcdefghij0123456789';
  await assert.rejects(service.publish(service.preview(work.id, work.version).token), /疑似凭据/u);
  assert.deepEqual(calls, []);
});

test('066 AC-2 未核实私库、保护分支、分支变化和预检期间改动均停止，绝不创建 PR 或自动重发', async () => {
  for (const flags of [{ private: false }, { protected: true }, { stale: true }, { changed: true }]) {
    const { work, remote, service, calls, writes, state } = fixture();
    Object.assign(remote, flags);
    if (flags.changed) remote.onRead = () => work.version++;
    await assert.rejects(service.publish(service.preview(work.id, work.version).token));
    assert.equal(calls.filter((p) => p === 'graphql').length, flags.stale ? 1 : 0);
    assert.equal(
      calls.some((p) => p.includes('pulls') || p.includes('refs') || p === '-X'),
      false,
    );
    assert.equal(state().receipts.length, 0);
    assert.equal(work.phase, 'final');
    assert.deepEqual(writes, []);
  }
});

test('066 AC-2 提交后回读失败只保留任务。重启需重新预览，同任务回读成功后不重复提交', async () => {
  const { service, work, state, remote, start, writes, calls } = fixture();
  const ticket = service.preview(work.id, work.version);
  remote.onCommit = () => (remote.incomplete = true);
  await assert.rejects(service.publish(ticket.token), /回读/u);
  assert.equal(state().receipts.length, 0);
  assert.equal(work.phase, 'final');
  const { jobId } = state().pending;
  assert.ok(jobId);
  const count = calls.length;
  service.close();
  remote.incomplete = false;
  const reopened = start();
  await assert.rejects(reopened.publish(ticket.token));
  const plan = reopened.preview(work.id, work.version);
  assert.equal(calls.length, count);
  assert.deepEqual(plan, { ...ticket, token: plan.token });
  assert.notEqual(plan.token, ticket.token);
  await reopened.publish(plan.token);
  assert.equal(writes.length, 1);
  assert.equal(state().receipts[0].jobId, jobId);
  assert.equal(work.phase, 'published');
});

test('066 AC-2 本机已有回执，作品标记中断后仅核对原版。回读期间变更不误标新稿', async () => {
  const { service, work, remote, options, state, writes } = fixture();
  const partial = createWritingPublication({
    ...options,
    published() {
      throw Error('状态保存中断');
    },
  });
  await assert.rejects(partial.publish(partial.preview(work.id, work.version).token), /保存中断/u);
  assert.equal(state().receipts.length, 1);
  await service.publish(service.preview(work.id, work.version).token);
  assert.equal(writes.length, 1);
  assert.equal(work.phase, 'published');
  Object.assign(work, { phase: 'final', version: 9, body: '第二版' });
  remote.onCommit = () => work.version++;
  await assert.rejects(service.publish(service.preview(work.id, work.version).token), /变化/u);
  assert.equal(state().receipts.at(-1).version, 9);
  assert.equal(work.phase, 'final');
});

test('066 AC-2 保留远端正文、历史和同名文件，重复确认不得把冲突视作提交成功', async () => {
  for (const conflict of ['current', 'history', 'next', 'same']) {
    const { service, work, files, writes, state } = fixture();
    const first = service.preview(work.id, work.version);
    if (conflict === 'same') {
      for (const path of [first.path, first.historyPath])
        files.set(path, blobSha(Buffer.from(first.content)));
    } else {
      await service.publish(first.token);
      Object.assign(work, { phase: 'final', version: 8, body: '第二版' });
      const { historyPath } = service.preview(work.id, work.version);
      const changed = { current: first.path, history: first.historyPath, next: historyPath };
      files.set(changed[conflict], 'e'.repeat(40));
    }
    const original = new Map(files);
    for (let i = 0; i < 2; i++)
      await assert.rejects(service.publish(service.preview(work.id, work.version).token), /远端/u);
    assert.equal(work.phase, 'final');
    assert.equal(writes.length, conflict === 'same' ? 0 : 1);
    assert.equal(state().receipts.length, writes.length);
    assert.deepEqual(files, original);
  }
});

test('066 AC-3 工作笔记与所有普通权限均不能沿用作品或其历史', () => {
  const permissions = { current: true, shelf: true, work: true, viewpoints: true, daily: true, inbox: true };
  const note = (path) => ({ kind: 'project', path, number: 1, text: '笔记内容' });
  for (const path of ['20-Areas/个人作品/样稿/正文.md', '20-Areas/个人作品/样稿/历史版本/v001.md']) {
    assert.equal(allowedNote(note(path), permissions), false);
    assert.equal(
      canReadTurn({ reply: '引用内容', sources: [note(path)] }, permissions, '文档', {}, () => true),
      false,
    );
  }
  assert.equal(allowedNote(note('20-Areas/个人作品集/工作记录.md'), permissions), true);
});

test('066 AC-1 过期预览在访问私库前停止，预检中到期也不会写入', async (t) => {
  const { service, work, calls, writes, remote } = fixture();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const initial = service.preview(work.id, work.version);
  now += 300000;
  await assert.rejects(service.publish(initial.token), /失效/);
  assert.equal(calls.length, 0);
  const next = service.preview(work.id, work.version);
  remote.onRead = () => {
    now += 300000;
  };
  await assert.rejects(service.publish(next.token), /重新核对/);
  assert.equal(writes.length, 0);
  assert.equal(work.phase, 'final');
});
