import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createArchiveSync } from '../src/main/archive-sync.js';

const document = '0011223344556677';
const when = '2027-04-10T10:00:00.000Z';
const turn = (question, fields = {}) => ({
  id: randomUUID(),
  createdAt: when,
  question,
  reply: '伙伴的私有答复',
  sources: [],
  state: 'complete',
  ...fields,
});

async function setup() {
  const session = {
    document,
    id: randomUUID(),
    createdAt: when,
    anchor: { text: '未进入候选的原文归档选区', page: null },
    turns: [turn('我过去不敢尝试，后来有了退路才愿意试。')],
  };
  const fail = new Set();
  let extractions = 0;
  const sync = createArchiveSync({
    database: ':memory:',
    library: {
      list: async () => ({ items: [{ id: document }] }),
      text: async () => ({
        item: { kind: 'web', title: '书房', importedAt: when },
        body: { text: '资料原文' },
      }),
    },
    discussionStore: {
      all: async () => [],
      async remove(id, before) {
        assert.equal(id, session.id);
        before?.(session);
      },
    },
    publisher: {
      snapshot: async () => ({ projects: [], sha: 'a'.repeat(40) }),
      async publish({ files }) {
        const kind = files.some((f) => f.path.includes('/观点/'))
          ? 'archive'
          : files.some((f) => f.path.includes('/讨论/'))
            ? 'discussion'
            : 'document';
        if (fail.has(kind)) throw Error('模拟发布失败');
        return { status: 'published', files: files.map(({ path }) => ({ path })) };
      },
      async removeDiscussion() {
        if (fail.has('deletion')) throw Error('模拟清理失败');
        return { status: 'published' };
      },
    },
    async distill() {
      ++extractions;
      if (fail.has('distill')) throw Error('模拟提炼失败');
      return { title: '机器整理的标题', markdown: '未经确认的机器猜想' };
    },
  });
  await sync.configure(true);
  await sync.run();
  function approve(turns = session.turns, overrides = {}) {
    sync.approve({
      sessionId: session.id,
      document,
      anchor: session.anchor,
      approvedAt: when,
      through: turns.at(-1).id,
      turns,
      ...overrides,
    });
  }
  function publish() {
    for (const item of session.turns) sync.enqueueDiscussion(session, item);
  }
  return { sync, session, approve, publish, fail, extractions: () => extractions };
}

test('045 AC-3 逐轮发布和提炼必须同时成立，冻结截止轮次，重叠批准不重复，投影只包含读者问题和定位', async () => {
  const { sync, session, publish, approve, extractions } = await setup();
  const [one] = session.turns;
  const two = turn('下一轮的问题');
  session.turns.push(two);
  publish();
  await sync.run();
  assert.deepEqual(sync.researchTurns(), []);
  const frozen = [one];
  approve(frozen);
  frozen.push(two);
  await sync.run();
  assert.deepEqual(sync.researchTurns(), [
    {
      document,
      session: session.id,
      round: 1,
      token: one.id,
      question: one.question,
      date: one.createdAt,
      files: [{ path: '20-Areas/阅读/书籍/书房-001122334455/讨论/' + session.id + '/第0001轮.md' }],
    },
  ]);
  approve();
  approve();
  await sync.run();
  assert.deepEqual(
    sync.researchTurns().map((r) => r.round),
    [2, 1],
  );
  assert.equal(extractions(), 2);
  assert.doesNotMatch(JSON.stringify(sync.researchTurns()), /选区|伙伴|机器|资料原文/u);
});

test('045 AC-3 单有提炼或逐轮发布失败不返回候选，重试逐轮发布不再提炼', async () => {
  const { sync, approve, publish, fail, extractions } = await setup();
  approve();
  await sync.run();
  assert.equal(sync.viewpoints().length, 1);
  assert.deepEqual(sync.researchTurns(), []);
  fail.add('discussion');
  publish();
  await sync.run();
  assert.equal(sync.status().jobs.find((j) => j.kind === 'discussion').status, 'failed');
  assert.deepEqual(sync.researchTurns(), []);
  fail.clear();
  sync.retry();
  await sync.run();
  assert.equal(sync.researchTurns().length, 1);
  assert.equal(extractions(), 1);
});

test('045 AC-3 提炼失败不可用。提炼完成但观点发布失败时，只依赖本机快照和已发布的逐轮记录', async () => {
  const { sync, approve, publish, fail, extractions } = await setup();
  fail.add('distill');
  publish();
  approve();
  await sync.run();
  assert.equal(sync.viewpoints().length, 0);
  assert.deepEqual(sync.researchTurns(), []);
  fail.clear();
  fail.add('archive');
  sync.retry();
  await sync.run();
  assert.equal(sync.viewpoints()[0].status, 'failed');
  assert.equal(sync.researchTurns().length, 1);
  fail.clear();
  sync.retry();
  await sync.run();
  assert.equal(sync.viewpoints()[0].status, 'published');
  assert.equal(sync.researchTurns().length, 1);
  assert.equal(extractions(), 2);
});

test('045 AC-3 未完成、邀请、回看及联网的轮次即使同批提炼发布也不能成为独立证据', async () => {
  const { sync, session, publish, approve } = await setup();
  for (const state of ['failed', 'cancelled', 'interrupted'])
    session.turns.push(turn('中断的问题', { state }));
  for (const action of ['invite', 'web', 'recall']) session.turns.push(turn('特殊发言', { action }));
  session.turns.push(turn('最后一次有效发言'));
  publish();
  approve();
  await sync.run();
  assert.deepEqual(
    sync.researchTurns().map((r) => r.round),
    [8, 1],
  );
});

test('045 AC-3 书籍、场次、轮次 ID、轮号、问题或冻结范围不同，都不能把两份快照拼成候选', async () => {
  const { sync, session, publish, approve } = await setup();
  const [one] = session.turns;
  publish();
  approve([one, turn('另一本文档的截止轮次')], { document: 'ffeeddccbbaa9988' });
  approve([one], { sessionId: randomUUID() });
  approve([{ ...one, id: randomUUID() }]);
  approve([turn('此前的另一轮'), one, turn('截止')]);
  approve([{ ...one, question: '提炼时内容不一致' }]);
  approve([one], { through: randomUUID() });
  await sync.run();
  assert.equal(sync.viewpoints().length, 6);
  assert.deepEqual(sync.researchTurns(), []);
});

test('045 AC-6 发起删除立即撤销投影，模拟远端清理失败、旧任务重试和重复入队均不能恢复', async () => {
  const { sync, session, publish, approve, fail } = await setup();
  publish();
  approve();
  await sync.run();
  assert.equal(sync.researchTurns().length, 1);
  fail.add('deletion');
  await sync.removeDiscussion(session.id);
  assert.deepEqual(sync.researchTurns(), []);
  await sync.run();
  assert.equal(sync.status().jobs.find((j) => j.kind === 'discussion-delete').status, 'failed');
  assert.throws(() => approve(), /已删除/u);
  publish();
  fail.clear();
  sync.retry();
  await sync.run();
  assert.deepEqual(sync.researchTurns(), []);
  assert.equal(sync.isDiscussionDeleted(session.id), true);
});
