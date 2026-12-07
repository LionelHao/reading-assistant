import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createArchiveSync } from '../src/main/archive-sync.js';
import { assertNoCredentials, discussionArchive, documentArchive, storageFiles } from '../src/main/archive-format.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';

const document = '1122334455667788';
const importedAt = '2026-12-06T01:02:03.000Z';
const anchor = { text: '选中的原文', page: null, scroll: 0 };
const turn = (id, question) => ({ id, question, reply: '完整答复', state: 'complete', sources: [] });
const original = Buffer.from([0xb6, 0xc1, 0xca, 0xe9]);

test('拒绝不生成归档，批准只冻结提议所列轮次且重复点击无副作用', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createDiscussionStore(root);
  const session = await store.create(document, anchor);
  const approved = [];
  const discussion = createDiscussions({ store, sync: { approve(snapshot) {
    approved.push(snapshot);
    return 'job';
  } } });
  await store.update(session.id, current => current.turns.push(turn('first', '应保存')));
  const declined = await discussion.propose(session.id);
  await discussion.respondToProposal(session.id, declined.proposal.id, '', false);
  assert.equal((await discussion.get(session.id)).proposal.state, 'declined');
  assert.deepEqual(approved, []);
  const offered = await discussion.propose(session.id);
  await store.update(session.id, current => current.turns.push(turn('later', '后续私下讨论')));
  await discussion.respondToProposal(session.id, offered.proposal.id, 'project', true);
  await discussion.respondToProposal(session.id, offered.proposal.id, 'project', true);
  assert.equal(approved.length, 1);
  assert.deepEqual(approved[0].turns.map(item => item.question), ['应保存']);
  assert.equal(approved[0].project, 'project');
  assert.equal((await discussion.get(session.id)).turns.length, 2);
});

test('开启后补同步原 TXT，已授权归档失败重试沿用观点并回读出处', async () => {
  const writes = [];
  let distillations = 0;
  let indexRefreshes = 0;
  let networkFailure = true;
  const library = {
    list: async () => ({ items: [{ id: document }] }),
    text: async () => ({ item: { kind: 'txt', title: '书目', importedAt }, body: { text: '读书' } }),
    original: async () => original,
  };
  const publisher = {
    snapshot: async () => ({ sha: 'fixed-head', projects: ['project'] }),
    publish: async input => {
      writes.push(input);
      if (input.references.length && networkFailure) throw new Error('temporary failure');
      return { status: 'published', sha: 'verified' };
    },
  };
  const sync = createArchiveSync({ database: ':memory:', library, publisher,
    projects: { refresh() { indexRefreshes += 1; } },
    distill: async snapshot => {
      distillations += 1;
      assert.equal(snapshot.turns[0].question, '应保存');
      return { title: '测试观点', markdown: '观点全文' };
    },
  });
  const snapshot = { sessionId: 'session', through: 'first', document, project: 'project', anchor,
    turns: [turn('first', '应保存')], approvedAt: importedAt };
  sync.enqueueDocument(document);
  assert.throws(() => sync.approve(snapshot), /先连接/);
  await sync.refreshProjects();
  assert.equal(sync.status().enabled, false);
  assert.deepEqual(writes, []);
  await sync.configure(true, '');
  await sync.run();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].files.find(file => file.path.endsWith('/原始.txt')).bytes, original);
  const id = sync.approve(snapshot);
  assert.equal(sync.approve(snapshot), id);
  await sync.run();
  assert.equal(sync.status().jobs[0].status, 'failed');
  assert.equal(indexRefreshes, 1);
  networkFailure = false;
  sync.retry();
  await sync.run();
  assert.equal(sync.status().jobs[0].receipt.sha, 'verified');
  assert.equal(distillations, 1);
  assert.equal(indexRefreshes, 2);
  assert.deepEqual(writes[1], writes[2]);
  assert.equal(writes[2].files.length, 2);
  assert.ok(writes[2].references.every(path => path.startsWith('00-Inbox/Clippings/')));
  assert.match(writes[2].files[0].bytes.toString(), /应保存\n\n### 回复（complete）\n\n完整答复/);
});

test('网页、PDF 页码和超长归档保留原文及可回溯的链接', async () => {
  const library = kind => ({ text: async () => ({ item: { title: '验证标题', kind, importedAt },
    body: kind === 'pdf' ? { pages: ['第一页原文', '第二页原文'] } : { text: '网站正文' },
  }) });
  assert.equal((await documentArchive(library('web'), document, '')).files[1].bytes.toString(), '网站正文');
  const source = await documentArchive(library('pdf'), document, 'project');
  assert.match(source.files[1].bytes.toString(), /第 1 页\n\n第一页原文\n\n## 第 2 页\n\n第二页原文/);
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 1, 0xfc);
  const [manifest, ...parts] = storageFiles('原始.txt', bytes);
  assert.deepEqual(Buffer.concat(parts.map(part => part.bytes)), bytes);
  assert.equal(JSON.parse(manifest.bytes).sha256, createHash('sha256').update(bytes).digest('hex'));
  const snapshot = { anchor, project: 'project', document, approvedAt: importedAt,
    turns: [{ ...turn('first', '问题'), reply: '甲'.repeat(1100000) }] };
  const archive = discussionArchive(snapshot, source, { title: '观点', markdown: '观点正文' }, '0123456789abcdef');
  assert.match(archive.files.find(file => file.path === archive.discussion).bytes.toString(), /\.md\.parts\/index\.json/);
  assert.ok(archive.files.some(file => file.path === archive.discussion + '.parts/0001.part'));
});

test('凭据检查可以拦截跨分片的疑似令牌且不会在错误中泄露内容', () => {
  const synthetic = 'ghp_' + 'Z'.repeat(36);
  const text = ' '.repeat(1024 * 1024 - 5) + synthetic + ' '.repeat(3 * 1024 * 1024);
  assert.throws(() => storageFiles('全文.txt', text), error =>
    error.message.includes('疑似凭据') && !error.message.includes(synthetic));
  assert.doesNotThrow(() => assertNoCredentials('示例配置 DEEPSEEK_API_KEY=example'));
});
