import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createArchiveSync } from '../src/main/archive-sync.js';
import { assertNoCredentials, booksFolder, discussionArchive, documentArchive, storageFiles, viewpointsFolder } from '../src/main/archive-format.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';
import { createGitHubPublisher } from '../src/main/github-publisher.js';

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
  await discussion.respondToProposal(session.id, declined.proposal.id, false);
  assert.equal((await discussion.get(session.id)).proposal.state, 'declined');
  assert.deepEqual(approved, []);
  const offered = await discussion.propose(session.id);
  await store.update(session.id, current => current.turns.push(turn('later', '后续私下讨论')));
  await discussion.respondToProposal(session.id, offered.proposal.id, true);
  await discussion.respondToProposal(session.id, offered.proposal.id, true);
  assert.equal(approved.length, 1);
  assert.deepEqual(approved[0].turns.map(item => item.question), ['应保存']);
  assert.equal(approved[0].project, undefined);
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
    repository: 'LionelHao/dev-brain',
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
  const snapshot = { sessionId: 'session', through: 'first', document, anchor,
    turns: [turn('first', '应保存')], approvedAt: importedAt };
  sync.enqueueDocument(document);
  assert.throws(() => sync.approve(snapshot), /先连接/);
  await sync.refreshProjects();
  assert.equal(sync.status().enabled, false);
  assert.deepEqual(writes, []);
  await sync.configure(true);
  await sync.run();
  assert.equal(writes.length, 1);
  assert.ok(writes[0].files.every(file => file.path.startsWith(booksFolder + '/')));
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
  assert.match(writes[2].files[0].path, /书籍\/书目-112233445566\/讨论\//);
  assert.ok(writes[2].files[1].path.startsWith(viewpointsFolder + '/'));
  assert.match(writes[2].files[1].bytes.toString(), /获批讨论/);
  assert.ok(writes[2].references.every(path => path.startsWith(booksFolder + '/')));
  assert.match(writes[2].files[0].bytes.toString(), /应保存\n\n### 回复（complete）\n\n完整答复/);
});

test('旧书架补齐书籍目录，保留历史回执并避免重复发布', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-sync-inbox-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = join(root, 'sync.sqlite');
  const existing = '8877665544332211';
  const files = [];
  const sync = createArchiveSync({
    database,
    library: {
      list: async () => ({ items: [{ id: existing }, { id: document }] }),
      text: async () => ({ item: { kind: 'web', title: '新正文', importedAt }, body: { text: '正文' } }),
    },
    publisher: {
      repository: 'LionelHao/dev-brain',
      snapshot: async () => ({ sha: 'main', projects: ['legacy-project'] }),
      publish: async input => {
        files.push(...input.files.map(file => file.path));
        return { status: 'published', sha: 'verified' };
      },
    },
  });
  const oldDatabase = new DatabaseSync(database);
  const existingId = createHash('sha256').update(JSON.stringify(['document', existing])).digest('hex');
  oldDatabase.prepare('INSERT INTO settings VALUES(1,?)')
    .run(JSON.stringify({ enabled: true, project: 'legacy-project', projects: ['legacy-project'] }));
  oldDatabase.prepare("INSERT INTO jobs VALUES(?,'document','legacy-project',?,'{}','published',?,NULL,?)")
    .run(existingId, existing, JSON.stringify({ sha: 'legacy-commit' }), importedAt);
  oldDatabase.close();

  assert.equal(sync.status().repository, 'LionelHao/dev-brain');
  assert.equal(sync.status().booksFolder, booksFolder);
  await sync.start();
  await sync.run();
  await sync.start();
  await sync.run();
  assert.equal(files.length, 4);
  const directories = new Set(files.map(path => path.split('/').slice(0, -1).join('/')));
  assert.equal(directories.size, 2);
  assert.ok(files.every(path => path.startsWith(booksFolder + '/')));
  assert.equal(sync.status(existingId).jobs.find(job => job.id === existingId).receipt.sha, 'legacy-commit');
  assert.equal(sync.status().jobs.find(job => job.id === existingId).project, 'legacy-project');
});

test('知识库连接固定请求 dev-brain 并拒绝不同仓库的响应', async () => {
  const requested = [];
  const publisher = createGitHubPublisher({
    api: async ([endpoint]) => {
      requested.push(endpoint);
      return { full_name: 'LionelHao/other-repo', private: true, default_branch: 'main', permissions: { push: true } };
    },
  });
  assert.equal(publisher.repository, 'LionelHao/dev-brain');
  await assert.rejects(publisher.snapshot(), /指定私有知识库/);
  assert.deepEqual(requested, ['repos/LionelHao/dev-brain', 'repos/LionelHao/dev-brain/branches/main']);
});

test('网页、PDF 页码和超长归档保留原文及可回溯的链接', async () => {
  const library = kind => ({ text: async () => ({ item: { title: '验证标题', kind, importedAt },
    body: kind === 'pdf' ? { pages: ['第一页原文', '第二页原文'] } : { text: '网站正文' },
  }) });
  assert.equal((await documentArchive(library('web'), document)).files[1].bytes.toString(), '网站正文');
  const source = await documentArchive(library('pdf'), document);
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

test('逐轮讨论按书回填且独立于授权观点，观点保留原文坐标', async () => {
  const book = '2233445566778899';
  const pdfAnchor = { text: '第 2 页的原文选区', page: 2, scroll: 130, start: 19, end: 29 };
  const session = { id: 'discussion-id', document: book, anchor: pdfAnchor, createdAt: importedAt,
    turns: [turn('first', '问题一'), { ...turn('second', '问题二'), state: 'cancelled', reply: '中途停止的片段' },
      { ...turn('pending', '生成中'), state: 'streaming' }] };
  const writes = [];
  let distillations = 0;
  const sync = createArchiveSync({
    database: ':memory:',
    library: {
      list: async () => ({ items: [{ id: book }] }),
      text: async () => ({ item: { title: '测试 PDF', kind: 'pdf', importedAt }, body: { pages: ['第一页', pdfAnchor.text] } }),
    },
    discussionStore: { all: async () => [session] },
    publisher: {
      repository: 'LionelHao/dev-brain', snapshot: async () => ({ sha: 'fixed', projects: [] }),
      publish: async input => {
        writes.push(input);
        return { status: 'published', files: input.files.map(({ path }) => ({ path, url: 'https://github.com/demo/blob/fixed/' + path })) };
      },
    },
    distill: async snapshot => {
      distillations += 1;
      assert.deepEqual(snapshot.turns.map(({ question }) => question), ['问题一']);
      return { title: '独立观点', markdown: '保留出处的结论。' };
    },
  });
  await sync.start();
  assert.equal(writes.length, 0);
  await sync.configure(true);
  await sync.run();
  assert.equal(distillations, 0);
  assert.deepEqual(sync.viewpoints(), []);
  const records = writes.flatMap(({ files }) => files.filter(({ path }) => path.includes('/讨论/')));
  assert.deepEqual(records.map(({ path }) => path.split('/').at(-1)), ['第0001轮.md', '第0002轮.md']);
  assert.ok(records.every(({ path }) => path.startsWith(booksFolder + '/测试 PDF-223344556677/讨论/discussion-id/')));
  assert.match(records[1].bytes.toString(), /中途停止的片段/);
  assert.match(records[0].bytes.toString(), /第 2 页/);
  await sync.start();
  await sync.run();
  assert.equal(writes.length, 3);
  sync.approve({ sessionId: session.id, through: 'first', document: book, anchor: pdfAnchor,
    turns: session.turns.slice(0, 1), approvedAt: importedAt });
  await sync.run();
  assert.equal(distillations, 1);
  const [viewpoint] = sync.viewpoints();
  assert.deepEqual(viewpoint.anchor, pdfAnchor);
  assert.equal(viewpoint.sessionId, session.id);
  assert.equal(viewpoint.document, book);
  assert.equal(viewpoint.documentTitle, '测试 PDF');
  assert.ok(viewpoint.url.includes('/' + viewpointsFolder + '/'));
});
