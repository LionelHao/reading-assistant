import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createArchiveSync } from '../src/main/archive-sync.js';
import { assertNoCredentials, booksFolder, discussionArchive, discussionRecord, documentArchive, storageFiles, viewpointsFolder } from '../src/main/archive-format.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';
import { standaloneWords } from '../src/main/domain/discussion-recall.ts';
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

test('089 新队列和旧任务重试均在同步与提炼前剔除本机来源，保留获准的引用编号', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-private-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = join(root, 'queue.sqlite');
  const writes = [];
  const distilled = [];
  const library = {
    list: async () => ({ items: [{ id: document }] }),
    text: async () => ({ item: { kind: 'web', title: '测试书', importedAt }, body: { text: '正文' } }),
  };
  const sync = createArchiveSync({
    database, library,
    publisher: {
      snapshot: async () => ({ sha: 'fixed', projects: [] }),
      publish: async ({ files }) => { writes.push(...files); return { status: 'published' }; },
    },
    distill: async snapshot => {
      distilled.push(structuredClone(snapshot));
      return { title: '观点', markdown: '合成观点' };
    },
  });
  await sync.configure(true);
  await sync.run();
  const shared = { number: 3, kind: 'project', path: '10-Projects/demo/a.md', title: '旧版引用', text: '可用原文' };
  const first = { ...turn('first', '我的问题'), reply: '我的答复[1][2][3]', sources: [
    { number: 1, kind: 'project', localOnly: true, title: '私人标题', text: '私人日记', path: 'Daily/a.md' },
    { number: 2, kind: 'project', memory: { session: 'private-id', round: 1 }, text: '私人讨论' },
    shared,
  ] };
  const session = { id: 'session', document, anchor, createdAt: importedAt, turns: [first] };
  sync.enqueueDiscussion(session, first);
  const id = sync.approve({ sessionId: session.id, through: first.id, document, anchor, turns: [first], approvedAt: importedAt });
  const db = new DatabaseSync(database);
  t.after(() => db.close());
  const rows = () => db.prepare("SELECT id,kind,payload FROM jobs WHERE kind IN ('discussion','archive')").all();
  const privateFields = /私人|Daily|private-id|localOnly|"memory"/u;
  const pending = rows();
  assert.equal(pending.length, 2);
  assert.doesNotMatch(JSON.stringify(pending), privateFields);
  assert.equal(first.sources.length, 3);

  // 将同一批待处理任务还原为未过滤的旧快照，重试必须沿用原 ID 与范围。
  for (const job of pending) {
    const payload = JSON.parse(job.payload);
    if (job.kind === 'discussion') payload.turn = first;
    else payload.turns = [first];
    db.prepare("UPDATE jobs SET payload=?,status='failed' WHERE id=?").run(JSON.stringify(payload), job.id);
  }
  sync.retry();
  await sync.run();
  assert.equal(sync.status(id).jobs.find(job => job.id === id).status, 'published');
  assert.equal(distilled.length, 1);
  assert.deepEqual(distilled[0].turns[0].sources, [shared]);
  assert.equal(distilled[0].turns[0].requiresLocalReview, true);
  assert.doesNotMatch(JSON.stringify([rows(), distilled]), privateFields);
  const records = writes.filter(file => file.path.includes('/讨论/'));
  assert.equal(records.length, 2);
  for (const { bytes } of records) {
    assert.doesNotMatch(bytes.toString(), privateFields);
    assert.match(bytes.toString(), /我的答复\[1\]\[2\]\[3\][\s\S]*\[3\] 旧版引用[\s\S]*可用原文/u);
  }
  const [local] = discussionRecord({ sessionId: session.id, document, anchor, turn: first, index: 0, createdAt: importedAt },
    await documentArchive(library, document));
  assert.deepEqual(records.find(file => file.path === local.path).bytes, local.bytes);
});

test('089 未标号的派生回答须在本机核验，旧版无依赖记录仍可独立回读', () => {
  const folder = booksFolder + '/测试书-' + document.slice(0, 12);
  const sessionId = '12345678-eeee-cccc-8888-0123456789ab';
  const files = [true, false].map(restricted => {
    const entry = turn('first', '接着说');
    if (restricted) entry.requiresLocalReview = true;
    const [file] = discussionRecord({ sessionId, document, anchor, turn: entry, index: 0, createdAt: importedAt },
      { folder, text: folder + '/全文.txt' });
    return [file.path, file.bytes.toString()];
  });
  assert.equal(standaloneWords(files[0][1], 1), undefined);
  assert.equal(standaloneWords(files[1][1], 1).question, '接着说');
  const result = execFileSync('python3', ['-I', '-B', '-c', `
import json, sys
sys.path.insert(0, "src/main")
from dev_brain_rounds import parse_round
print(json.dumps([parse_round(path, data.encode()).standalone for path, data in json.load(sys.stdin)]))
`], { input: JSON.stringify(files), encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result), [false, true]);
});

test('删除会话撤销旧任务，暂停上传时仍能重试知识库删除', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-discussion-delete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createDiscussionStore(join(root, 'discussions'));
  const session = await store.create(document, anchor);
  const neighbor = await store.create(document, anchor);
  const first = turn('first', '待删除的问题');
  await store.update(session.id, current => current.turns.push(first));
  await store.update(neighbor.id, current => current.turns.push(turn('other', '保留的问题')));

  const calls = [];
  const deletes = [];
  let offline = true;
  let finishUpload;
  let interruptUpload;
  const database = join(root, 'queue.sqlite');
  const options = {
    database, discussionStore: store,
    library: {
      list: async () => ({ items: [{ id: document }] }),
      text: async () => ({ item: { kind: 'web', title: '书目', importedAt }, body: { text: '读书' } }),
    },
    publisher: {
      repository: 'LionelHao/dev-brain',
      snapshot: async () => ({ sha: 'fixed', projects: [] }),
      publish: async input => {
        calls.push(input);
        if (interruptUpload && input.files.some(({ path }) => path.includes('/' + session.id + '/'))) {
          interruptUpload();
          await finishUpload;
        }
        return { status: 'published' };
      },
      removeDiscussion: async scope => {
        deletes.push(scope);
        if (offline) throw new Error('暂时离线');
        return { status: 'published', head: 'verified' };
      },
    },
    distill: async () => ({ title: '该会话的观点', markdown: '该会话的结论' }),
  };
  let sync = createArchiveSync(options);
  const discussions = createDiscussions({ store, sync });
  await sync.configure(true);
  await sync.run();
  const archiveId = sync.approve({ sessionId: session.id, through: 'first', document, anchor,
    turns: [first], approvedAt: importedAt });
  await sync.run();
  assert.equal(sync.viewpoints().length, 1);

  const second = turn('second', '同步途中删除');
  const updated = await store.update(session.id, current => current.turns.push(second));
  const started = new Promise(resolve => { interruptUpload = resolve; });
  let release;
  finishUpload = new Promise(resolve => { release = resolve; });
  sync.enqueueDiscussion(updated, second);
  await started;
  const { jobId, remote } = await discussions.remove(session.id);
  assert.equal(remote, true);
  assert.deepEqual((await store.list(document)).map(record => record.id), [neighbor.id]);
  assert.deepEqual(sync.viewpoints(), []);
  assert.deepEqual(await discussions.remove(session.id), { jobId, remote });
  await sync.configure(false);
  release();
  await sync.run();
  assert.equal(sync.status(jobId).jobs.find(job => job.id === jobId).status, 'failed');
  assert.deepEqual(deletes[0].archiveIds, [{ id: archiveId, project: '' }]);
  assert.equal(deletes[0].uploadIds.length, 3);

  // A new worker sees the saved deletion even though the local discussion is gone and uploads are paused.
  sync = createArchiveSync(options);
  assert.equal(sync.isDiscussionDeleted(session.id), true);
  assert.equal(sync.isDiscussionDeleted(neighbor.id), false);
  const oldPath = '20-Areas/阅读/书籍/书-' + document.slice(0, 12) + '/讨论/';
  const withdrawn = [
    oldPath + session.id + '/第0001轮.md',
    oldPath + '阅读讨论-' + archiveId.slice(0, 16) + '.md',
    '20-Areas/观点/观点-' + archiveId.slice(0, 16) + '.md',
  ];
  assert.deepEqual(sync.withdrawnPaths([...withdrawn, oldPath + neighbor.id + '/第0001轮.md']), withdrawn);
  offline = false;
  sync.retry(jobId);
  await sync.run();
  assert.equal(sync.status(jobId).jobs.find(job => job.id === jobId).receipt.head, 'verified');
  assert.deepEqual(deletes[0], deletes[1]);
  const uploads = calls.length;
  await sync.configure(true);
  sync.enqueueDiscussion(updated, second);
  await sync.run();
  assert.equal(calls.length, uploads);
  assert.deepEqual((await store.list(document)).map(record => record.id), [neighbor.id]);
});

test('未同步的本机讨论可删除，写入队列失败时仍保留原会话', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-local-delete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createDiscussionStore(root);
  const session = await store.create(document, anchor);
  await store.update(session.id, current => current.turns.push(turn('first', '本机讨论')));
  await assert.rejects(store.remove(session.id, () => { throw new Error('本机队列不可写'); }), /不可写/);
  assert.equal((await store.read(session.id)).turns.length, 1);
  const sync = createArchiveSync({ database: ':memory:', discussionStore: store, publisher: {
    repository: 'LionelHao/dev-brain', removeDiscussion: () => assert.fail('本机讨论无需访问 GitHub'),
  } });
  const result = await sync.removeDiscussion(session.id);
  await sync.run();
  assert.equal(result.remote, false);
  assert.deepEqual(await store.list(document), []);
  assert.equal(sync.status(result.jobId).jobs[0].status, 'published');
});

for (const protectedMain of [false, true]) {
  test(protectedMain ? 'GitHub 保护分支合入后才确认删除完成' : 'GitHub 删除只触及该会话，分支头更新时重新核对', async () => {
    const repository = 'LionelHao/dev-brain';
    const sessionId = '11111111-2222-3333-4444-555555555555';
    const archiveId = 'a'.repeat(64);
    const deletionId = 'd'.repeat(64);
    const book = `${booksFolder}/书目-${document.slice(0, 12)}`;
    const discussionPath = `${book}/讨论/${sessionId}/第0001轮.md`;
    const viewpoint = `${viewpointsFolder}/该观点-${archiveId.slice(0, 16)}.md`;
    const approved = `阅读讨论-${archiveId.slice(0, 16)}.md`;
    const remove = [discussionPath, `${discussionPath}.parts/index.json`, `${discussionPath}.parts/0001.part`,
      `${book}/讨论/${approved}`, viewpoint, `10-Projects/old/讨论/${approved}`, `10-Projects/old/观点/旧观点-${archiveId.slice(0, 16)}.md`];
    const keep = [`${book}/全文.txt`, `${book}/讨论/${sessionId}/备注.md`, `${book}/讨论/另一个会话/第0001轮.md`,
      `${viewpointsFolder}/另一条观点.md`, `10-Projects/other/讨论/${approved}`];
    const tree = [...remove, ...keep].map(path => ({ path, type: 'blob', sha: path }));
    const main = '1'.repeat(40);
    const updated = '2'.repeat(40);
    const concurrentHead = '3'.repeat(40);
    const branch = `codex/reading-assistant-${deletionId}`;
    let mainHead = main;
    let updatedTree;
    let protectedBranch;
    let pull;
    let stale = true;
    const closed = new Set();
    const api = async (args, data) => {
      const endpoint = args.at(-1).replace('repos/' + repository, '');
      if (!endpoint) return { full_name: repository, private: true, default_branch: 'main', permissions: { push: true } };
      if (endpoint === '/branches/main') return { commit: { sha: mainHead }, protected: protectedMain };
      if (endpoint === '/branches/' + encodeURIComponent(branch)) {
        if (!protectedBranch) throw new Error('Branch not found');
        return { commit: { sha: protectedBranch } };
      }
      if (endpoint.startsWith('/git/trees/')) return { tree: endpoint.includes(updated) ? updatedTree : tree };
      if (endpoint.startsWith('/pulls?state=open')) return [[
        { number: 9, head: { repo: { full_name: repository }, ref: `codex/reading-assistant-${archiveId}` } },
        { number: 10, head: { repo: { full_name: repository }, ref: 'unrelated' } },
      ].filter(pr => !closed.has(pr.number))];
      if (endpoint === '/pulls/9') {
        assert.deepEqual(data, { state: 'closed' });
        closed.add(9);
        return { state: 'closed' };
      }
      if (endpoint.startsWith('/pulls?state=all')) return pull ? [pull] : [];
      if (endpoint === '/git/refs') {
        assert.deepEqual(data, { ref: `refs/heads/${branch}`, sha: main });
        protectedBranch = main;
        return {};
      }
      if (endpoint === 'graphql') {
        const { fileChanges, expectedHeadOid, branch: target } = data.variables.input;
        assert.equal(target.branchName, protectedMain ? branch : 'main');
        assert.equal(expectedHeadOid, mainHead);
        assert.deepEqual(fileChanges.additions, []);
        assert.deepEqual(fileChanges.deletions.map(file => file.path), remove);
        if (!protectedMain && stale) {
          stale = false;
          mainHead = concurrentHead;
          tree.push({ path: '新增加的笔记.md', type: 'blob', sha: 'new-note' });
          keep.push('新增加的笔记.md');
          throw Object.assign(new Error('stale'), { code: 'STALE_HEAD' });
        }
        protectedBranch = updated;
        updatedTree = tree.filter(entry => keep.includes(entry.path));
        if (!protectedMain) mainHead = updated;
        return { data: { createCommitOnBranch: { commit: { oid: updated } } } };
      }
      if (endpoint === '/pulls') {
        assert.equal(data.draft, true);
        pull = { state: 'open', html_url: `https://github.com/${repository}/pull/11` };
        return pull;
      }
      assert.fail('unexpected request ' + args.join(' '));
    };
    const publisher = createGitHubPublisher({ api, verifyRules: false });
    const scope = { document, sessionId, jobId: deletionId, uploadIds: [archiveId], archiveIds: [{ id: archiveId, project: 'old' }] };
    if (protectedMain) {
      assert.equal((await publisher.removeDiscussion(scope)).status, 'review');
      assert.equal((await publisher.removeDiscussion(scope)).status, 'review');
      mainHead = updated;
      pull.state = 'closed';
    } else {
      const result = await publisher.removeDiscussion(scope);
      assert.equal(result.status, 'published');
      assert.equal(result.sha, updated);
    }
    assert.deepEqual(updatedTree.map(entry => entry.path), keep);
    assert.deepEqual([...closed], [9]);
    assert.deepEqual(await publisher.removeDiscussion(scope), { status: 'published', head: updated });
  });
}
