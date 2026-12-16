import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionTelemetry } from '../src/main/discussion-telemetry.ts';
import { flushMetrics } from '../src/main/ai/observability/metrics.ts';
import { createPortableRag } from '../src/main/portable-rag.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createReflectionStore } from '../src/main/reflection-store.ts';
import { createCompanionSettings } from '../src/main/infrastructure/companion-settings.ts';
import { prompt, roster } from '../src/main/ai/prompts/index.ts';
import { createCompanionRegistry } from '../src/main/infrastructure/companion-registry.ts';
import { planRetrievalIntent } from '../src/main/ai/chains/retrieval-intent.ts';
import { discussionRecord } from '../src/main/archive-format.js';
import { speechTranscript } from '../src/main/domain/companions.ts';

const materials = [
  ['重读札记', '2022-05-01', '这一章再读一次，我怎么知道自己读得更深了？'],
  ['练习曲', '2024-05-01', '这八小节我愿意每天练，因为回放能听见哪一个音变稳了。'],
  ['页边笔记', '2025-05-01', '同一页我隔月写了两次批注，才看出我换了理由。'],
];
const one = { ids: ['wenchuan'], mode: 'independent' };
const review = { ...one, topic: '', from: '2022-01-01', to: '2025-12-31' };
const decide = (offer, indices) => ({
  token: offer.token,
  approved: true,
  selected: indices.map((i) => offer.groups[i].id),
});
const plan = JSON.stringify({ scope: 'current', discussion: 'reflect', queries: [] });
const thought = '【假设】也许进步需要一种能被听见的方式。';
const speak =
  '【事实】读到你和求真谈重读时的疑问[1]。后来你对照批注才看见理由变了[2]。\n\n【追问】当变化很难察觉，你靠什么判断继续下去是否值得？';

async function setup(t, entries = materials, traceMode = 'off') {
  const home = await mkdtemp(join(tmpdir(), 'reading-037-'));
  const env = process.env;
  process.env = {
    ...env,
    DEEPSEEK_API_KEY: 'offline-fixture',
    DEEPSEEK_BASE_URL: 'https://reflection.invalid/v1',
    READING_LANGSMITH_MODE: traceMode,
    LANGSMITH_PROJECT: 'synthetic-reflection',
    LANGSMITH_API_KEY: 'synthetic-receiver-only',
  };
  const store = createDiscussionStore(join(home, 'discussions'));
  const registry = createCompanionRegistry(join(home, 'companions'), roster, prompt);
  const settings = createCompanionSettings(join(home, 'prefs.json'), registry);
  const today = await store.create('d'.repeat(64), { text: '她把展签遮住了。', page: 1, scope: 'selection' });
  const batches = [],
    rows = [],
    sessions = [],
    distilled = [],
    sent = [],
    requests = [],
    replies = [],
    lookups = [],
    queued = [];
  const sha = 'e'.repeat(40);
  let db;
  t.after(async () => {
    db?.close();
    process.env = env;
    await rm(home, { recursive: true, force: true });
  });
  for (const [i, [title, date, text, correction]] of entries.entries()) {
    const doc = 'abc'[i].repeat(64),
      folder = '20-Areas/阅读/书籍/' + title + '-' + doc.slice(0, 12);
    const local = await store.create(doc, { text: '这是一段合成选文。', scope: 'selection', page: 1 });
    const record = await store.update(local.id, (s) => {
      s.turns = [text, correction].filter(Boolean).map((question) => {
        const speeches = [
          {
            name: '求真',
            partnerId: 'qiuzhen',
            text: '可以想想你会多注意什么。',
            phase: 'first',
            state: 'complete',
          },
        ];
        return {
          id: randomUUID(),
          state: 'complete',
          question,
          speeches,
          reply: speechTranscript(speeches),
          createdAt: date + 'T12:00:00.000Z',
          sources: [],
        };
      });
    });
    sessions.push(record.id);
    for (const [index, turn] of record.turns.entries()) {
      const [file] = discussionRecord(
        { ...record, sessionId: record.id, index, turn },
        { folder, text: folder + '/全文.txt' },
      );
      const oid = createHash('sha1')
        .update('blob ' + file.bytes.length + '\0')
        .update(file.bytes)
        .digest('hex');
      rows.push({ path: file.path, oid, matched: !index, sha, standalone: true, locator: 'L15-L23', date });
    }
  }
  const projects = {
    async recall(query, current, explicit, paths, signal, options) {
      signal.throwIfAborted();
      lookups.push({ query, explicit, paths, options });
      const result = rows.filter(
        (row) => !options.exclude.includes(row.path.split('/')[5]) && (!paths || paths.includes(row.path)),
      );
      return paths ? result.toReversed() : result;
    },
    async vaultStatus() {
      return { current: true, indexedSha: sha, mirrorSha: sha };
    },
    async verifyReview(sources) {
      return sources.every((s) => rows.some((r) => r.path === s.path && r.oid === s.oid));
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) === 'https://api.smith.langchain.com/runs/batch') {
      batches.push(JSON.parse(Buffer.from(init.body).toString()).post);
      return new Response('{}');
    }
    assert.equal(String(url), 'https://reflection.invalid/v1/chat/completions');
    const messages = JSON.parse(init.body).messages;
    requests.push(messages);
    const next = replies.shift();
    assert.ok(next, 'unexpected external generation');
    const content = typeof next === 'function' ? await next() : next;
    const data = JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] });
    return new Response('data: ' + data + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const portable = createPortableRag({}, projects);
  function restart() {
    db?.close();
    db = createReflectionStore(join(home, 'reflection.sqlite3'), {
      async publishReflection({ path, content, allowed }) {
        assert.ok(await allowed());
        sent.push({ path, content });
        return 'a'.repeat(40);
      },
    });
    const host = createDiscussions({
      store,
      portable,
      ...(traceMode !== 'off' && { telemetry: createDiscussionTelemetry(join(home, 'review.jsonl')) }),
      reflections: db,
      projects,
      companionSettings: settings,
      planIntent: planRetrievalIntent,
      library: { info: async (id) => ({ id, title: '展厅散步', kind: 'txt' }) },
      sync: {
        researchTurns: () => distilled,
        enqueueDiscussion: (_s, turn) => queued.push(turn.id),
        removeDiscussion: (id) => store.remove(id),
      },
    });
    const api = host.reflection;
    return {
      api,
      host,
      run: (input) => api.start(input, new AbortController().signal),
      ask: (question, options) =>
        host.ask(today.id, question, undefined, () => {}, new AbortController().signal, options),
    };
  }
  return {
    ...restart(),
    restart,
    store,
    portable,
    batches,
    rows,
    projects,
    replies,
    requests,
    lookups,
    sessions,
    distilled,
    queued,
    sent,
    registry,
    settings,
  };
}

test('037 无主题三场只选两场，独答隔离，交叉有证据，重开后重新批准，独立同步并选择清理', async (t) => {
  const f = await setup(t);
  const input = { ...review, ids: ['wenchuan', 'mingbian'], mode: 'exchange' };
  await f.api.change({ type: 'mark', session: f.sessions[0], marked: true });
  const { recallOffer } = await f.run(input);
  assert.deepEqual(
    recallOffer.groups.map((g) => g.title),
    materials.map((m) => m[0]),
  );
  assert.equal(f.lookups[0].query, '');
  assert.deepEqual(f.lookups[0].options.marks, [f.sessions[0]]);
  assert.equal(f.requests.length, 0);
  assert.equal(f.api.snapshot().reviews.length, 0);
  assert.doesNotMatch(JSON.stringify(recallOffer), /八小节|再读一次|换了理由|原文|目录|第0001轮/);
  const approval = { ...input, recall: decide(recallOffer, [0, 2]) };
  f.replies.push(speak, thought, thought, thought);
  const { review: record } = await f.run(approval);
  assert.equal(record.state, 'complete');
  assert.match(record.reply, /当变化很难察觉/);
  assert.deepEqual(
    record.sources.map((s) => [s.session, s.round, s.number]),
    [
      [f.sessions[0], 1, 1],
      [f.sessions[2], 1, 2],
    ],
  );
  assert.equal(f.requests.length, 4);
  assert.equal(f.queued.length, 0);
  assert.doesNotMatch(JSON.stringify(f.requests), /八小节|练习曲/);
  for (const [i, messages] of f.requests.entries()) {
    const payload = JSON.parse(messages.at(-1).content);
    assert.deepEqual(
      payload.recalledDiscussion.map((r) => r.title),
      ['重读札记', '页边笔记'],
    );
    assert.equal(payload.firstRound?.length, i < 2 ? undefined : 2);
    assert.match(messages[0].content, /读者主动发起思想回顾/);
    assert.doesNotMatch(messages[0].content, /隔月写了两次/);
  }
  await assert.rejects(f.run(approval), /失效/);
  assert.deepEqual(f.api.snapshot().questions, []);
  const q = (await f.api.change({ type: 'create', title: '如何判断自己在进步？', sessions: [f.sessions[0]] }))
    .questions[0];
  const { api, run, host } = f.restart();
  assert.equal(api.snapshot().reviews[0].reply, record.reply);
  assert.deepEqual(api.snapshot().settings, { questions: false, reviews: false });
  const more = { ...review, topic: q.title, questionId: q.id, parentId: record.id };
  const offer = (await run(more)).recallOffer;
  assert.deepEqual(f.lookups.at(-1).options.preferred, [f.sessions[0], f.sessions[2]]);
  assert.equal(f.requests.length, 4);
  f.replies.push(thought);
  await run({ ...more, recall: decide(offer, [0]) });
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /当变化很难察觉|换了理由/);
  await api.change({ type: 'settings', questions: true, reviews: false });
  await api.publish(api.preview().token);
  assert.equal(f.sent.length, 1);
  assert.doesNotMatch(f.sent[0].content, /求真|重读札记|原文/);
  await api.change({ type: 'settings', questions: false, reviews: true });
  await api.publish(api.preview().token);
  assert.equal(f.sent.length, 3);
  const impact = await api.impact(f.sessions[0]);
  assert.equal(impact.reviews.length, 2);
  assert.equal(impact.questions.length, 1);
  await assert.rejects(
    host.remove(f.sessions[0], { token: impact.token, reviews: [randomUUID()], questions: [] }),
    /范围/,
  );
  const { token } = await api.impact(f.sessions[0]);
  await host.remove(f.sessions[0], { token, reviews: [record.id], questions: [] });
  const saved = f.restart().api.snapshot();
  assert.deepEqual(saved.questions[0].invalid, [f.sessions[0]]);
  assert.equal(saved.reviews.length, 1);
  assert.deepEqual(saved.reviews[0].invalid, [f.sessions[0]]);
  assert.deepEqual(saved.marks, []);
});

for (const mode of ['full', 'metrics']) {
  test('037 AC-9 模拟追踪 ' + mode + ' 不接收候选、授权令牌或未选讨论', async (t) => {
    const f = await setup(t, materials, mode);
    const { recallOffer } = await f.run(review);
    await flushMetrics();
    assert.equal(f.batches.length, 0);
    f.replies.push(speak);
    await f.run({ ...review, recall: decide(recallOffer, [0, 2]) });
    await flushMetrics();
    assert.ok(f.batches.length);
    const payload = JSON.stringify(f.batches);
    assert.doesNotMatch(payload, /练习曲|八小节|synthetic-receiver-only|offline-fixture/);
    for (const key of [recallOffer.token, ...recallOffer.groups.map((g) => g.id)])
      assert.ok(!payload.includes(key));
    if (mode === 'metrics') assert.doesNotMatch(payload, /重读札记|再读一次|换了理由|recalledDiscussion/);
    else {
      assert.match(payload, /再读一次/);
      assert.match(payload, /换了理由/);
    }
  });
}

test('037 AC-5 旧轮所用的第三本书中途退出共享目录，下一位不能继承其中的转述', async (t) => {
  const f = await setup(t);
  const books = [...'abcd'].map((letter) => ({ id: letter.repeat(64) }));
  f.portable.setCatalog(books);
  await f.store.update(f.sessions[0], (s) => {
    s.turns[0].focusDocuments = [books[1].id];
  });
  const input = { ids: ['wenchuan', 'mingbian'], mode: 'independent' };
  const question = '如果很难知道阅读有没有进步，我还值得再读一次吗？';
  const { recallOffer } = await f.ask(question, input);
  f.replies.push(plan, () => {
    f.portable.setCatalog(books.filter((b) => b !== books[1]));
    return thought;
  });
  const result = await f.ask(question, { ...input, recall: decide(recallOffer, [0]) });
  assert.equal(result.turns[0].state, 'failed');
  assert.match(result.turns[0].error, /来源或授权/);
  assert.match(result.turns[0].reply, /进步需要/);
  assert.equal(f.requests.length, 2);
});

test('037 AC-4 明确拒绝回看时，两个入口都不发现旧讨论，书旁仍回答本次提问', async (t) => {
  const f = await setup(t);
  for (const topic of [
    '不参考历史记录，谈谈阅读和成长',
    '不看以往讨论，只谈当下',
    '不看别的讨论，只谈今天',
  ]) {
    await assert.rejects(f.run({ ...review, topic }), /限定了资料范围/);
    f.replies.push(plan, thought);
    const session = await f.ask(topic, one);
    assert.equal(session.turns.at(-1).state, 'complete');
    assert.match(session.turns.at(-1).reply, /进步需要/);
    assert.equal(f.lookups.length, 0);
  }
  assert.equal(f.requests.length, 6);
});

test('060 AC-15 回顾重新核对未引用的本机来源，撤权后不再打开或发布', async (t) => {
  const f = await setup(t);
  const { recallOffer } = await f.run(review);
  f.replies.push(speak);
  const { review: saved } = await f.run({ ...review, recall: decide(recallOffer, [0, 2]) });
  await f.api.change({ type: 'settings', questions: false, reviews: true });
  const { token } = f.api.preview();
  const old = await f.store.read(f.sessions[0]);
  await f.store.update(old.id, () => {}, {
    turnId: old.turns[0].id,
    sources: [{ kind: 'project', number: 1, title: '未引私密日记', text: '日记原文', path: 'Daily/1.md' }],
  });
  await assert.rejects(f.api.source(saved.id, 1), /失效/);
  await f.api.publish(token);
  assert.equal(f.sent.length, 0);
});

test('037 AC-8 手机旧轮插入改变轮号后，不能再用原序号核对或同步回顾', async (t) => {
  const f = await setup(t);
  const { recallOffer } = await f.run(review);
  f.replies.push(speak);
  const { review: saved } = await f.run({ ...review, recall: decide(recallOffer, [0, 2]) });
  const url = await f.api.source(saved.id, 1);
  assert.ok(url.endsWith('/' + f.rows[0].path.split('/').map(encodeURIComponent).join('/') + '#L15-L23'));
  await assert.rejects(f.api.source(saved.id, 3), /失效/);
  await assert.rejects(f.api.source(randomUUID(), 1), /失效/);
  await f.api.change({ type: 'settings', questions: false, reviews: true });
  const { token } = f.api.preview();
  const old = await f.store.read(f.sessions[0]);
  await f.store.mergeCloudTurn(old.document, old.id, old.anchor, {
    id: randomUUID(),
    state: 'complete',
    question: '更早的问题',
    reply: '更早的答复',
    sources: [],
    createdAt: '2021-01-01T00:00:00.000Z',
  });
  await assert.rejects(f.api.source(saved.id, 1), /失效/);
  await f.api.publish(token);
  assert.equal(f.sent.length, 0);
  assert.equal(f.requests.length, 1);
});

test('037 授权不能改题、换人、跨时段、选择伪造条目、过期重放或替换材料', async (t) => {
  const f = await setup(t);
  for (const change of [
    { topic: '换题' },
    { ids: ['mingbian'] },
    { from: '2023-01-01' },
    { mode: 'exchange', ids: ['mingbian', 'wenchuan'] },
  ]) {
    const offer = (await f.run(review)).recallOffer;
    const input = { ...review, recall: decide(offer, [1]) };
    await assert.rejects(f.run({ ...input, ...change }), /失效/);
    await assert.rejects(f.run(input), /失效/);
  }
  const offer = (await f.run(review)).recallOffer;
  await assert.rejects(
    f.run({ ...review, recall: { token: offer.token, approved: true, selected: [randomUUID()] } }),
    /失效/,
  );
  const offer2 = (await f.run(review)).recallOffer;
  f.rows[0].oid = 'f'.repeat(40);
  await assert.rejects(f.run({ ...review, recall: decide(offer2, [0]) }), /失效/);
  assert.equal(f.requests.length, 0);
  assert.equal(f.api.snapshot().reviews.length, 0);
});

test('037 连续发言中途撤销资料权限，已可见段落保留，不再调用下一位伙伴', async (t) => {
  const f = await setup(t);
  const input = { ...review, ids: ['wenchuan', 'mingbian'] };
  const { recallOffer } = await f.run(input);
  f.replies.push(async () => {
    const prefs = await f.settings.read();
    await f.settings.save({ ...prefs, sources: { ...prefs.sources, shelf: false } });
    return thought;
  });
  await assert.rejects(f.run({ ...input, recall: decide(recallOffer, [0, 2]) }), /来源或授权/);
  assert.equal(f.requests.length, 1);
  const [saved] = f.api.snapshot().reviews;
  assert.equal(saved.state, 'failed');
  assert.match(saved.reply, /进步需要/);
  assert.equal((await f.run(review)).recallOffer, undefined);
});

test('037 书旁多场与回顾不串用许可。取消后无落盘，选择子集只交给本轮回答', async (t) => {
  const f = await setup(t);
  const text = '如果很难知道阅读有没有进步，我还值得再读一次吗？';
  const { recallOffer } = await f.ask(text, one);
  assert.equal(recallOffer.groups.length, 3);
  const input = { ...one, recall: decide(recallOffer, [0, 2]) };
  await assert.rejects(f.run({ ...review, recall: input.recall }), /失效/);
  f.replies.push(plan, speak);
  const result = await f.ask(text, input);
  assert.equal(result.turns[0].state, 'complete', result.turns[0].error);
  assert.match(result.turns[0].reply, /求真/);
  assert.doesNotMatch(JSON.stringify(f.requests[0]), /换了理由|八小节|重读札记/);
  assert.doesNotMatch(JSON.stringify(f.requests[1]), /八小节/);
  const offer = (await f.run(review)).recallOffer;
  f.api.cancel();
  await assert.rejects(f.run({ ...review, recall: decide(offer, [0]) }), /失效/);
  assert.equal(f.api.snapshot().reviews.length, 0);
  assert.equal(f.queued.length, 1);
});

test('037 AC-1 旧话只是设想，拦截把它写成习惯的陈述和诱导追问，保留开放追问', async (t) => {
  const f = await setup(t, [['听课笔记', '2023-09-07', '假如我先做题再听课，会学得更好吗？']]);
  const topic = '我一般听完课才做题。';
  const { recallOffer } = await f.run({ ...review, topic });
  f.replies.push(
    '【事实】你和求真谈过，你当时每次都先做题[1]。\n\n【追问】是什么让你改变了学习顺序？\n\n【追问】你听课时最希望弄清什么？',
  );
  const response = await f.run({ ...review, topic, recall: decide(recallOffer, [0]) });
  assert.doesNotMatch(response.review.reply, /每次都|改变了学习顺序/);
  assert.match(response.review.reply, /最希望弄清什么/);
});

test('037 AC-1 更正失去证据资格后，不单独推荐早先的说法', async (t) => {
  const f = await setup(t, [['习作', '2023-09-07', '我总是先写提纲。', '更正一下，只有写长篇时才这样。']]);
  f.rows[1].oid = 'f'.repeat(40);
  const result = await f.run(review);
  assert.equal(result.recallOffer, undefined);
  assert.match(result.note, /核实/);
  assert.equal(f.requests.length, 0);
});

test('037 M05 M06 与后续更正，核对模拟原话的可见用途与正确出处', async (t) => {
  const file = new URL('../specs/030-companion-cases/cases/M.json', import.meta.url);
  const cases = JSON.parse(await readFile(file, 'utf8'));
  for (const id of ['M05', 'M06', '更正']) {
    await t.test(id, async (sub) => {
      const row = cases.find((c) => c.id === (id === '更正' ? 'M05' : id));
      const text = row.history[0].match(/读者“([^”]+)”/u)[1];
      const f = await setup(sub, [
        ['画廊日记', '2023-09-07', text, id === '更正' ? '更正一下，那只是我设想的顺序。' : undefined],
      ]);
      const { recallOffer } = await f.ask(row.steps[0], one);
      assert.equal(f.requests.length, 0);
      const answer =
        id === 'M05'
          ? '【事实】你和求真聊过先看画再读展签[1]。现在你先读展签。\n\n【追问】哪次经历让你调换了顺序？'
          : id === 'M06'
            ? '【事实】你和求真谈过一种假设，先看画再读展签会怎样[1]。\n\n【追问】你先注意到什么？'
            : '【事实】和求真谈到先看画时[1]，你后来更正那只是设想[2]。';
      f.replies.push(
        plan,
        '【推论】我会把先读展签当成一种提示，先试试自己能否看见它没写到的细节。\n\n' + answer,
      );
      const result = await f.ask(row.steps[0], {
        ...one,
        recall: { token: recallOffer.token, approved: true },
      });
      const turn = result.turns[0];
      assert.equal(turn.state, 'complete', turn.error);
      assert.match(
        turn.reply,
        id === 'M05' ? /求真.+先看画.+现在你先读展签。\s+哪次经历/u : id === 'M06' ? /假设/u : /更正.+\[2\]/u,
      );
      assert.equal(turn.sources[0].path, f.rows[0].path);
      assert.doesNotMatch(JSON.stringify(f.requests[0]), /画廊日记/);
      assert.equal(JSON.parse(f.requests[1].at(-1).content).recalledDiscussion[0].question, text);
      assert.match(f.requests[1][0].content, /过去只问过/);
    });
  }
});

const researchTopic = '能否恢复原样，会影响我愿不愿意尝试吗？';
const newObservation =
  '我以前一直不敢尝试自由职业。后来公司允许我申请六个月的停薪留职，我突然觉得可以试一试了。';
const study = [
  ['修画札记', '2021-05-19', '我试过补色，后来还是把试色片取下了。'],
  ['录音日记', '2023-07-11', '我愿意剪辑，因为母带还在。'],
  ['选择', '2099-05-03', newObservation],
];
const hypothesis = {
  hypothesis: '留有退路时我更敢尝试。',
  alternative: '也许是我不愿意承担对别人的伤害。',
  challenge: '同样能恢复原样，我仍取下了试色片。',
  gap: '有明确的保留期限会不会影响是否愿意尝试？',
  progress: '把愿不愿试和决定保留分成两件事。',
  followUp: '谁会承担后果？',
  citations: [1, 2],
};
const findingResponse = (change = false) =>
  JSON.stringify({
    action: 'record',
    finding: change
      ? {
          ...hypothesis,
          hypothesis: '能否反悔，可能会改变尝试的意愿。',
          progress: '停薪留职提供了以前没有的选择，仍需核对其他因素。',
        }
      : hypothesis,
    anchors: change ? ['我试过补色', '停薪留职'] : ['我试过补色', '母带还在'],
  });
async function beginStudy(f) {
  const {
    questions: [q],
  } = await f.api.change({ type: 'create', title: researchTopic, sessions: [] });
  const {
    research: [p],
  } = await f.api.research({ type: 'begin', questionId: q.id });
  return { ...one, topic: q.title, questionId: q.id, research: { questionVersion: 1, revision: p.revision } };
}

test('050 AC-5 研究候选已就绪但伙伴发言被拦时保留失败记录，不声称新增档案', async (t) => {
  const f = await setup(t, study);
  const input = await beginStudy(f);
  const { recallOffer } = await f.run(input);
  f.replies.push(findingResponse(), findingResponse(), '【事实】原文确认可以恢复。[99]');
  const result = await f.run({ ...input, recall: decide(recallOffer, [0, 1]) });
  assert.equal(result.review.state, 'failed');
  assert.equal(result.review.reply, '');
  assert.equal(f.requests.length, 3);
  assert.equal(f.api.snapshot().research[0].editions.length, 0);
  assert.match(result.researchNote, /未完成.*未增加版本/u);
  assert.doesNotMatch(result.researchNote, /已增加一版/u);
});

test('045 旧解释被否定后，跨年新材料只进本机候选。显式再审选两场，历史决定不会转送给模型', async (t) => {
  const f = await setup(t, study, 'full');
  const input = await beginStudy(f);
  const { recallOffer: offer } = await f.run(input);
  assert.deepEqual(offer.partners, ['问川', '思想发现 Agent']);
  assert.doesNotMatch(JSON.stringify(offer), /取下了|母带还在|停薪留职/);
  assert.equal(f.requests.length, 0);
  f.replies.push(findingResponse(), findingResponse(), thought);
  const first = await f.run({ ...input, recall: decide(offer, [0, 1]) });
  assert.match(first.researchNote, /增加一版/);
  assert.equal(f.requests.length, 3);
  assert.doesNotMatch(JSON.stringify(f.requests), /停薪留职/);
  assert.doesNotMatch(JSON.stringify(f.requests[2]), /退路时我更敢尝试/);
  const state = await f.api.research({
    type: 'decide',
    questionId: input.questionId,
    revision: 2,
    reviewId: first.review.id,
    choice: 'reject',
    reason: '我更关心私人备忘甲。',
  });
  assert.equal(state.research[0].decisions.length, 1);
  assert.deepEqual(state.candidates, []);
  const job = await f.store.read(f.sessions[2]);
  f.distilled.push({
    session: job.id,
    document: job.document,
    token: job.turns[0].id,
    date: job.turns[0].createdAt,
    question: newObservation,
    round: 1,
    files: [{ path: f.rows[2].path }],
  });
  const { api, run } = f.restart();
  const dashboard = await api.dashboard();
  assert.equal(dashboard.candidates[0].revisit, first.review.id);
  assert.equal(dashboard.candidates[0].round, 1);
  assert.doesNotMatch(JSON.stringify(dashboard.candidates), /私人备忘甲|停薪留职/);
  const again = { ...input, research: { revision: 3, questionVersion: 1 } };
  const second = (await run(again)).recallOffer;
  assert.deepEqual(
    f.lookups.at(-1).options.priority.map((row) => row.session),
    [job.id, ...f.sessions.slice(0, 2)],
  );
  assert.equal(f.requests.length, 3);
  f.replies.push(findingResponse(true), findingResponse(true), thought);
  const response = await run({ ...again, recall: decide(second, [0, 2]) });
  assert.match(response.researchNote, /增加一版/);
  const project = api.snapshot().research[0];
  assert.equal(project.editions.length, 2);
  assert.equal(project.decisions[0].choice, 'reject');
  assert.equal(project.status, 'waiting');
  assert.doesNotMatch(JSON.stringify(f.requests.slice(3)), /私人备忘甲|母带还在/);
  await flushMetrics();
  assert.doesNotMatch(JSON.stringify(f.batches), /私人备忘甲|更敢尝试|research_propose|research_check/);
  assert.equal(f.requests.length, 6);
  assert.deepEqual((await api.dashboard()).candidates, []);
});

test('045 绑定主动研究许可，改用普通回顾、暂停、撤权和取消都不能发起下一次研究调用', async (t) => {
  const f = await setup(t, study);
  const input = await beginStudy(f);
  const offer = (await f.run(input)).recallOffer;
  const { research, ...ordinary } = input;
  assert.equal(research.revision, 1);
  await assert.rejects(f.run({ ...ordinary, recall: decide(offer, [0]) }), /失效/);
  const declined = (await f.run(input)).recallOffer;
  await f.run({ ...input, recall: { token: declined.token, approved: false } });
  assert.equal(f.requests.length, 0);
  const next = (await f.run(input)).recallOffer;
  f.replies.push(async () => {
    await f.api.research({ type: 'status', questionId: input.questionId, revision: 1, status: 'paused' });
    return findingResponse();
  });
  await assert.rejects(f.run({ ...input, recall: decide(next, [0, 1]) }), /已变化/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.api.snapshot().reviews[0].state, 'failed');
  assert.equal(f.api.snapshot().research[0].editions.length, 0);
  await assert.rejects(f.run(input), /已变化/);
});

test('045 日常讨论只为强信号提升旧场次，旧推测不塞进查询和日常模型请求', async (t) => {
  const f = await setup(t, study);
  const input = await beginStudy(f);
  const offer = (await f.run(input)).recallOffer;
  f.replies.push(findingResponse(), findingResponse(), thought);
  await f.run({ ...input, recall: decide(offer, [0, 1]) });
  const next = await f.ask(newObservation, one);
  assert.deepEqual(f.lookups.at(-1).options.preferred, f.sessions.slice(0, 2));
  assert.ok(next.recallOffer);
  assert.equal(f.lookups.at(-1).query.includes('退路时'), false);
  f.replies.push(plan, thought);
  await f.ask(newObservation, { ...one, recall: decide(next.recallOffer, [0]) });
  assert.equal(f.requests.length, 5);
  assert.doesNotMatch(JSON.stringify(f.requests.slice(3)), /更敢尝试|谁会承担后果/);
  await f.ask(newObservation, one);
  assert.equal(f.lookups.at(-1).options.preferred, undefined);
});

for (const mode of ['metrics', 'full']) {
  test('049 AC-1、AC-3、AC-4 自建伙伴参与思想回顾，按版本批准并核对模拟追踪 ' + mode, async (t) => {
    const f = await setup(t, materials, mode);
    const draft = { name: '望舒', description: '观察人物沉默的原因', soul: '原版常看留白。', invite: false };
    const { id, version } = await f.registry.create(draft);
    await f.registry.create({
      name: '晚晴',
      description: '比较细微语气',
      soul: '另一份私有人格。',
      invite: true,
    });
    const input = { ...review, ids: [id] };
    const first = (await f.run(input)).recallOffer;
    assert.deepEqual(first.partners, ['望舒']);
    await f.registry.update({ ...draft, id, version, soul: '新版用反例。' });
    await assert.rejects(f.run({ ...input, recall: decide(first, [0, 2]) }), /已失效/);
    assert.equal(f.requests.length, 0);
    assert.equal(f.api.snapshot().reviews.length, 0);
    const { recallOffer } = await f.run(input);
    f.replies.push(speak);
    const { review: saved } = await f.run({ ...input, recall: decide(recallOffer, [0, 2]) });
    assert.equal(saved.state, 'complete');
    assert.match(saved.reply, /望舒/);
    assert.equal(f.requests.length, 1);
    assert.match(f.requests[0][0].content, /新版用反例/);
    assert.doesNotMatch(JSON.stringify(f.api.snapshot()), /新版用反例|私有人格|原版常看/);
    await flushMetrics();
    assert.ok(f.batches.length);
    const traces = JSON.stringify(f.batches);
    assert.doesNotMatch(JSON.stringify([f.requests, f.batches]), /晚晴|私有人格|比较细微语气|原版常看/);
    assert.equal(traces.includes('新版用反例'), mode === 'full');
    if (mode === 'metrics') assert.doesNotMatch(traces, /望舒|沉默的原因/);
  });
}
