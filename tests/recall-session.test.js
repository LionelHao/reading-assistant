import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { distillViewpoint } from '../src/main/ai/graphs/archive.ts';
import { createDiscussionTelemetry } from '../src/main/discussion-telemetry.ts';
import { flushMetrics } from '../src/main/ai/observability/metrics.ts';
import { createPortableRag } from '../src/main/portable-rag.js';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createCompanionSettings } from '../src/main/infrastructure/companion-settings.ts';
import { createCompanionRegistry } from '../src/main/infrastructure/companion-registry.ts';
import { roster } from '../src/main/ai/prompts/companions.ts';
import { prompt } from '../src/main/ai/prompts/index.ts';
import { planRetrievalIntent } from '../src/main/ai/chains/retrieval-intent.ts';
import { discussionRecord } from '../src/main/archive-format.js';
import { speechTranscript } from '../src/main/domain/companions.ts';
import { recallIntent } from '../src/main/domain/discussion-recall.ts';
import { explicitLocalScope } from '../src/main/ai/graphs/intent-policy.ts';

const question = '如果没人看我的文章，我大概就不会写了。';
const direct = '当年关掉读书榜以后，我说发生了什么？';
const options = { ids: ['wenchuan'], mode: 'independent' };
const l4 = { ids: ['wenchuan', 'mingbian'], mode: 'exchange' };
const first = '私人线索甲。关了读书榜，我恐怕连书都不会翻。';
const second = '关了榜，倒是把一章读了三遍，还给作者写了封信。';
const recalled =
  '【事实】我读到你和明辨聊过读书榜[1]。后来你给作者写了封信[2]。\n\n【追问】你最想让谁读到那篇文章？';
const normal = '【假设】你也许在寻找可以说话的人。';
const plan = { scope: 'current', discussion: 'reflect', queries: [] };
const idA = 'a'.repeat(64),
  idB = 'b'.repeat(64),
  revision = 'c'.repeat(40);

async function setup(t, mode = 'off') {
  const home = await mkdtemp(join(tmpdir(), 'reading-recall-test-'));
  const previous = process.env;
  process.env = {
    ...previous,
    READING_LANGSMITH_MODE: mode,
    LANGSMITH_PROJECT: 'recall-test',
    LANGSMITH_API_KEY: 'synthetic-telemetry-only',
    DEEPSEEK_API_KEY: 'test-only',
    DEEPSEEK_BASE_URL: 'https://simulation.invalid/v1',
  };
  t.after(async () => {
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  const store = createDiscussionStore(join(home, 'sessions'));
  const registry = createCompanionRegistry(join(home, 'companions'), roster, prompt);
  const settings = createCompanionSettings(join(home, 'prefs.json'), registry);
  const { id } = await store.create(idA, {
    text: '如果掌声消失，我们还愿意继续做这件事吗？',
    page: null,
    scope: 'selection',
  });
  const past = await store.create(idB, { text: '知足者富。', page: 8, scope: 'selection' });
  const original = await store.update(past.id, (s) => {
    s.turns = [first, second].map((question, index) => {
      const speeches = [
        {
          name: '明辨',
          partnerId: 'mingbian',
          phase: 'first',
          state: 'complete',
          text: index === 0 ? '你把别人的认可当成了开始的通行证。' : '那封信也有一位读者。',
        },
      ];
      return {
        id: randomUUID(),
        state: 'complete',
        question,
        speeches,
        reply: speechTranscript(speeches),
        sources: [],
        createdAt: '2024-11-1' + (index + 1) + 'T12:00:00.000Z',
      };
    });
  });
  const folder = '20-Areas/阅读/书籍/道德经-' + idB.slice(0, 12);
  const records = original.turns.map((turn, index) => {
    const [file] = discussionRecord(
      { ...original, sessionId: past.id, turn, index },
      { folder, text: folder + '/全文.txt' },
    );
    const oid = createHash('sha1')
      .update('blob ' + file.bytes.length + '\0')
      .update(file.bytes)
      .digest('hex');
    return {
      path: file.path,
      oid,
      original: file.bytes.toString(),
      matched: !index,
      sha: revision,
      standalone: true,
      locator: 'L15-L23',
      date: turn.createdAt.slice(0, 10),
    };
  });
  const batches = [];
  const requests = [],
    lookups = [],
    queue = [],
    responses = [],
    updates = [];
  function hits(paths) {
    return records.map(({ original, ...row }) => (paths?.includes(row.path) ? { ...row, original } : row));
  }
  const project = {
    async recall(query, current, explicit, paths) {
      lookups.push({ query, current, explicit, paths });
      return hits(paths);
    },
    async search() {
      return {
        hits: [
          { kind: 'project', text: first, path: records[0].path, title: '逐轮记录' },
          { kind: 'project', text: second, path: folder + '/讨论/阅读讨论-00.md', title: '合订记录' },
          { kind: 'project', text: '普通知识笔记', path: '30-Knowledge/写作.md', title: '一篇笔记' },
        ],
      };
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) === 'https://api.smith.langchain.com/runs/batch') {
      batches.push(JSON.parse(Buffer.from(init.body).toString()).post);
      return new Response('{}');
    }
    assert.equal(String(url), 'https://simulation.invalid/v1/chat/completions');
    const messages = JSON.parse(init.body).messages;
    requests.push(messages);
    const response = responses.shift();
    if (response === null) return new Response('', { status: 503 });
    assert.ok(response, 'unexpected generation');
    const content = typeof response === 'string' ? response : JSON.stringify(response);
    const stream = JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] });
    return new Response('data: ' + stream + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const suggest = t.mock.fn(async () => false);
  const sync = { enqueueDiscussion: (_, turn) => queue.push(structuredClone(turn)) };
  const portable = createPortableRag({}, project);
  const deps = {
    store,
    portable,
    ...(mode !== 'off' && { telemetry: createDiscussionTelemetry(join(home, 'recall.jsonl')) }),
    companionSettings: settings,
    planIntent: planRetrievalIntent,
    library: { info: async () => ({ id: idA, title: '写作', kind: 'txt' }) },
    projects: project,
    sync,
    publicWeb: { enabled: async () => true, search: () => assert.fail('unexpected web call') },
    suggestArchive: suggest,
  };
  const host = createDiscussions(deps);
  const send = (text = question, opts = options, session = id, retry) =>
    host.ask(
      session,
      text,
      retry,
      (update) => updates.push(structuredClone(update)),
      new AbortController().signal,
      opts,
    );
  const choice = (offer, approved = true, opts = options) => ({
    ...opts,
    recall: { token: offer.token, approved },
  });
  return {
    home,
    batches,
    portable,
    id,
    past,
    store,
    settings,
    host,
    project,
    sync,
    send,
    choice,
    records,
    requests,
    lookups,
    responses,
    queue,
    updates,
    suggest,
  };
}

test('026 AC-1,3,4,6,7 先提示，批准后四次发言共享同组原话，规划、存档和后续不复制原记录', async (t) => {
  const f = await setup(t);
  const { recallOffer: offer } = await f.send(question, l4);
  assert.deepEqual(offer, {
    token: offer.token,
    title: '道德经',
    partners: ['问川', '明辨'],
    rounds: [
      { round: 1, date: '2024-11-11' },
      { round: 2, date: '2024-11-12' },
    ],
  });
  assert.equal(f.lookups[0].paths, undefined);
  assert.equal(f.requests.length + f.queue.length + f.updates.length, 0);
  assert.equal((await f.store.read(f.id)).turns.length, 0);
  f.responses.push(plan, recalled, recalled, normal, normal);
  const opts = f.choice(offer, true, l4);
  const results = await Promise.allSettled([f.send(question, opts), f.send(question, opts)]);
  assert.deepEqual(
    results.map((r) => r.status),
    ['fulfilled', 'rejected'],
  );
  const turn = results[0].value.turns[0];
  assert.equal(turn.state, 'complete', turn.error);
  assert.equal(turn.action, 'recall');
  assert.equal(f.requests.length, 5);
  assert.deepEqual(
    f.lookups[1].paths,
    f.records.map((r) => r.path),
  );
  assert.doesNotMatch(JSON.stringify(f.requests[0]), /私人线索|读书榜|道德经/u);
  for (const messages of f.requests.slice(1)) {
    const input = JSON.parse(messages.at(-1).content);
    assert.deepEqual(
      input.recalledDiscussion.map((row) => row.question),
      [first, second],
    );
    assert.equal(input.recalledDiscussion[0].replies[0].partnerId, 'mingbian');
    assert.equal(input.question, question);
  }
  assert.match(turn.reply, /给作者写了封信\[2\]/u);
  assert.equal(f.suggest.mock.callCount(), 0);
  assert.equal(f.queue.length, 1);
  assert.doesNotMatch(JSON.stringify([f.queue, f.updates, turn]), /私人线索甲|通行证|recalledDiscussion/u);
  assert.deepEqual(
    turn.sources.map((s) => s.number),
    [1, 2],
  );
  assert.ok(turn.sources.every((s) => s.url.includes(revision) && s.url.endsWith('#L15-L23')));
  await assert.rejects(f.send(question, opts), /失效/);
  f.responses.push(plan, normal);
  await f.send('别翻旧讨论，再谈谈这里。');
  assert.doesNotMatch(JSON.stringify(f.requests.slice(5)), /私人线索|读书榜|道德经|写了封信/u);
  assert.equal(f.lookups.length, 2);
});

test('026 AC-1,7 明确追问也先提示，查个人库的直接问题不会把今天的选段带进受限回答', async (t) => {
  const f = await setup(t);
  for (const text of [direct, '只查知识库，' + direct]) {
    const { recallOffer: offer } = await f.send(text);
    assert.ok(offer);
    assert.ok(f.lookups.at(-1).explicit);
    f.responses.push({ scope: 'projects', queries: [{ aspect: '回看', localQuery: '读书榜' }] }, recalled);
    const result = await f.send(text, f.choice(offer));
    const turn = result.turns.at(-1);
    assert.equal(turn.state, 'complete', turn.error);
    assert.match(turn.reply, /和明辨聊过读书榜/);
    const answer = JSON.parse(f.requests.at(-1).at(-1).content);
    assert.equal(answer.recalledDiscussion[1].question, second);
    if (text !== direct) assert.doesNotMatch(JSON.stringify(f.requests.slice(-2)), /掌声消失/);
  }
});

test('026 AC-5,7 只聊这次后不重复追问，明确查库不能直接传原讨论或合订副本', async (t) => {
  const f = await setup(t);
  const { recallOffer: offer } = await f.send();
  f.responses.push(plan, normal, plan, normal);
  const result = await f.send(question, f.choice(offer, false));
  assert.equal(result.turns[0].reply, '**问川**\n\n你也许在寻找可以说话的人。');
  assert.equal((await f.send()).turns.length, 2);
  assert.ok(f.lookups.every((item) => !item.paths));
  f.responses.push(
    { scope: 'projects', queries: [{ aspect: '写作', localQuery: '写作' }] },
    '普通知识笔记[1]。',
  );
  const last = (await f.send('只查知识库，写作笔记有哪些？')).turns.at(-1);
  assert.equal(last.state, 'complete', last.error);
  assert.deepEqual(
    last.sources.map((s) => s.text),
    ['普通知识笔记'],
  );
  assert.doesNotMatch(JSON.stringify(f.requests), /私人线索甲|读书榜|关了榜|道德经/u);
});

test('026 AC-5,7 会话、身份、内容、时效、授权与版本都在发送前复核', async (t) => {
  const f = await setup(t);
  const action = async () => f.choice((await f.send()).recallOffer);
  let opts = await action();
  assert.equal(f.host.dismiss(f.id, opts.recall.token), true);
  await assert.rejects(f.send(question, opts), /失效/);
  opts = await action();
  await assert.rejects(f.send(question, { ...opts, ids: ['boyuan'] }), /失效/);
  await assert.rejects(f.send(question + '换题', await action()), /失效/);
  const other = await f.store.create(idA, { text: '新选段', page: null });
  await assert.rejects(f.send(question, await action(), other.id), /失效/);
  opts = await action();
  await f.host.get(f.id);
  await assert.rejects(f.send(question, opts), /失效/);
  opts = await action();
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + 301000);
  await assert.rejects(f.send(question, opts), /失效/);
  clock.mock.restore();
  opts = await action();
  f.records[1].sha = 'f'.repeat(40);
  await assert.rejects(f.send(question, opts), /失效/);
  f.records[1].sha = revision;
  opts = await action();
  const { preferences } = await f.settings.status();
  await f.settings.save({ ...preferences, sources: { ...preferences.sources, work: true } });
  await assert.rejects(f.send(question, opts), /失效/);
  opts = await action();
  f.sync.isDiscussionDeleted = (id) => id === f.past.id;
  await assert.rejects(f.send(question, opts), /失效/);
  assert.equal(f.requests.length + f.queue.length, 0);
});

test('049 AC-4 同一接收者改版后旧回看许可失效，未参与者的编辑不影响新许可', async (t) => {
  const f = await setup(t);
  const { registry } = f.settings;
  async function edit(id, soul) {
    const { name, description, invite, version } = registry.get(id);
    return registry.update({ id, name, description, invite, version, soul });
  }
  const { recallOffer: earlier } = await f.send();
  const updated = await edit('wenchuan', '新版问川先辨清问题。');
  await assert.rejects(f.send(question, f.choice(earlier)), /失效/);
  assert.equal(f.lookups.length, 1);
  assert.equal(f.requests.length + f.queue.length + f.updates.length, 0);
  assert.equal((await f.store.read(f.id)).turns.length, 0);

  const { recallOffer: fresh } = await f.send();
  assert.notEqual(fresh.token, earlier.token);
  assert.deepEqual(fresh.partners, earlier.partners);
  const other = await edit('boyuan', '新版博远比较不同情境。');
  f.responses.push(plan, recalled);
  const [turn] = (await f.send(question, f.choice(fresh))).turns;
  assert.equal(turn.state, 'complete', turn.error);
  assert.equal(turn.speeches[0].version, updated.version);
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests[1][0].content.includes(updated.soul));
  assert.ok(!JSON.stringify(f.requests).includes(other.soul));
  assert.equal(JSON.parse(f.requests[1].at(-1).content).recalledDiscussion[0].question, first);
});

test('026 AC-2 禁止触发和一般问题不查过往讨论', () => {
  for (const text of [
    '只看选区，回忆当年聊过的事',
    '仅根据本书，谈谈读书榜',
    '查书架上的原文',
    '请别翻旧讨论',
    '不查上次的聊天记录',
    '请不要再查我们上次聊的读书榜',
    '别再提那次我们说的读书榜',
    '请别回看其他讨论。聊聊外部奖励',
    '不想回顾以前的记忆',
    '这个词怎么读？',
    '原文在哪一页？',
    '第 2 轮说了什么？',
    '嗯？',
  ]) {
    assert.equal(recallIntent(text, explicitLocalScope(text)), undefined, text);
  }
  assert.notEqual(recallIntent('作者为什么把童年回忆写成一场梦？', null), 'explicit');
  assert.equal(recallIntent('请回忆一下上次聊过的内在动机', null), 'explicit');
  assert.equal(recallIntent(question, null), 'related');
  assert.equal(recallIntent(direct, null), 'explicit');
});

test('026 AC-5,6 失败重试不能使用旧授权，换一场必须排除已删除的原件', async (t) => {
  const f = await setup(t);
  const { recallOffer } = await f.send();
  f.responses.push(plan, null);
  const failed = (await f.send(question, f.choice(recallOffer))).turns[0];
  assert.equal(failed.state, 'failed');
  await assert.rejects(
    f.host.ask(f.id, question, failed.id, () => {}, new AbortController().signal),
    /许可/,
  );
  await f.store.remove(f.past.id);
  f.responses.push(plan, normal);
  const next = (await f.send()).turns.at(-1);
  assert.equal(next.state, 'complete');
  assert.doesNotMatch(JSON.stringify(f.requests.slice(2)), /私人线索甲/u);
});

test('026 AC-3,5 只有知识库原件时保留匿名归属，不从正文反推稳定 ID', async (t) => {
  const f = await setup(t);
  const absent = randomUUID();
  for (const record of f.records) record.path = record.path.replace(f.past.id, absent);
  const { recallOffer } = await f.send();
  f.responses.push(plan, '【事实】你和当时的助理讨论过读书榜[1]。');
  const result = await f.send(question, f.choice(recallOffer));
  assert.equal(result.turns[0].state, 'complete', result.turns[0].error);
  const old = JSON.parse(f.requests.at(-1).at(-1).content).recalledDiscussion;
  assert.equal(old[0].replies[0].partnerId, undefined);
  assert.equal(old[0].replies[0].name, '当时的助理');
});

test('026 AC-5 规划后若本地索引版本变化，历史原话不会送给发言者', async (t) => {
  const f = await setup(t);
  const { recallOffer } = await f.send();
  f.project.vaultStatus = async () => ({
    current: true,
    indexedSha: 'd'.repeat(40),
    mirrorSha: 'd'.repeat(40),
  });
  f.responses.push(plan);
  const turn = (await f.send(question, f.choice(recallOffer))).turns[0];
  assert.equal(turn.state, 'failed');
  assert.match(turn.error, /来源或授权/);
  assert.equal(f.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(f.requests), /读书榜|私人线索/);
});

test('026 AC-6 后续另行授权的归档兼容回看轮次，只接收冻结的本轮对话', async (t) => {
  const f = await setup(t);
  const { recallOffer } = await f.send();
  f.responses.push(plan, recalled);
  const session = await f.send(question, f.choice(recallOffer));
  const snapshot = {
    sessionId: f.id,
    document: idA,
    through: session.turns[0].id,
    approvedAt: new Date().toISOString(),
    anchor: session.anchor,
    turns: session.turns,
  };
  f.responses.push({ title: '想给谁看', markdown: '没有形成定论。' });
  const viewpoint = await distillViewpoint(snapshot);
  assert.equal(viewpoint.title, '想给谁看');
  const saved = JSON.parse(f.requests.at(-1).at(-1).content);
  assert.equal(saved.turns[0].action, 'recall');
  assert.doesNotMatch(JSON.stringify(saved), /私人线索甲|通行证|recalledDiscussion/);
});

test('026 AC-5 同一提问区分未命中、权限不足与索引不可用，不生成猜测', async (t) => {
  const f = await setup(t);
  f.portable.setCatalog([{ id: idA }]);
  for (const record of f.records)
    record.path = record.path.replace(f.past.id, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  const without = async (pattern) => {
    const target = await f.store.create(idA, { text: '当前选段', page: null });
    const result = await f.send(direct, options, target.id);
    assert.equal(result.recallOffer, undefined);
    assert.match(result.turns.at(-1).reply, pattern);
  };
  await without(/权限/);
  f.project.recall = async () => [];
  await without(/没有找到/);
  f.project.recall = async () => {
    throw new Error('不得展示原始异常');
  };
  await without(/暂时无法读取/);
  assert.equal(f.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(f.updates), /不得展示原始异常/);
});

for (const mode of ['metrics', 'full']) {
  test('026 AC-6 ' + mode + ' 仅追踪实际授权的模型调用，发现与凭证不出站', async (t) => {
    const f = await setup(t, mode);
    const { recallOffer } = await f.send();
    await flushMetrics();
    assert.equal(f.batches.length, 0);
    f.responses.push(plan, recalled);
    const next = await f.send(question, f.choice(recallOffer));
    assert.equal(next.turns[0].state, 'complete', next.turns[0].error);
    await flushMetrics();
    assert.ok(f.batches.length);
    const payload = JSON.stringify(f.batches);
    assert.ok(!payload.includes(recallOffer.token));
    assert.doesNotMatch(payload, /synthetic-telemetry-only|test-only/);
    if (mode === 'metrics')
      assert.doesNotMatch(payload, /道德经|私人线索甲|读书榜|recalledDiscussion|给作者/);
    else assert.match(payload, /私人线索甲/);
  });
}

test('060 AC-15 跨场回看也重新检查未引用的本机摘录和间接复述依赖', async (t) => {
  const f = await setup(t);
  const old = await f.store.read(f.past.id);
  const { recallOffer } = await f.send(direct);
  assert.ok(recallOffer);
  await f.store.update(old.id, () => {}, {
    turnId: old.turns[0].id, sources: [], dependencies: ['daily'],
  });
  await assert.rejects(f.send(direct, f.choice(recallOffer)), /失效/);
  const denied = await f.send(direct);
  assert.equal(denied.recallOffer, undefined);
  assert.equal(f.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(f.updates), /私人线索|dependencies/);
});

test('026 AC-5 旧讨论带有已撤销的日记引用，即使确为原件也不提示或转送', async (t) => {
  const f = await setup(t);
  const session = await f.store.update(f.past.id, (item) => {
    item.turns[0].sources = [
      { kind: 'project', number: 1, path: 'Daily/test.md', title: '日记', text: '日记中的私密原话' },
    ];
  });
  const folder = f.records[0].path.split('/讨论/')[0];
  const [file] = discussionRecord(
    { ...session, sessionId: session.id, index: 0, turn: session.turns[0] },
    { folder, text: folder + '/全文.txt' },
  );
  Object.assign(f.records[0], {
    standalone: false,
    original: file.bytes.toString(),
    oid: createHash('sha1')
      .update('blob ' + file.bytes.length + '\0')
      .update(file.bytes)
      .digest('hex'),
  });
  const result = await f.send(direct);
  assert.equal(result.recallOffer, undefined);
  assert.match(result.turns[0].reply, /权限/);
  assert.doesNotMatch(JSON.stringify(f.updates), /私人线索|私密原话/);
  assert.equal(f.requests.length, 0);
});
