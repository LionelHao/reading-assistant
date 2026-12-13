import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createCompanionSettings } from '../src/main/infrastructure/companion-settings.ts';
import { registerCompanions, roster } from '../src/main/ai/prompts/companions.ts';

const question = '知足会影响我的成长动力吗？';
const initial = '【假设】也许你更看重帮助同伴的过程。';
const invite =
  initial + '\n\n【建议】{"kind":"invite","partnerId":"yanqiu","reason":"辨清语境中的足和富有何关联"}';
const web =
  initial + '\n\n【建议】{"kind":"web","query":"内在动机研究","reason":"需要比较不同动机能维持多久"}';
const pair = { ids: ['wenchuan', 'mingbian'], mode: 'exchange' };

async function fixture(t, replies = []) {
  const home = await mkdtemp(join(tmpdir(), 'reading-companion-'));
  const previous = process.env;
  process.env = {
    ...previous,
    DEEPSEEK_BASE_URL: 'https://only-model.invalid/v1',
    DEEPSEEK_API_KEY: 'offline-only',
  };
  t.after(async () => {
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://only-model.invalid/v1/chat/completions');
    calls.push(JSON.parse(options.body).messages);
    const content = replies.shift();
    if (content === null) return new Response('', { status: 503 });
    assert.equal(typeof content, 'string');
    const stream = JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] });
    return new Response('data: ' + stream + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const store = createDiscussionStore(join(home, 'conversations'));
  const settingsPath = join(home, 'prefs.json');
  const settings = createCompanionSettings(settingsPath, roster);
  const anchor = { scope: 'selection', text: '知足者富。', page: null };
  const { id } = await store.create('book', anchor);
  const search = t.mock.fn(async () => ({
    sources: [
      { kind: 'web', title: '合成资料', text: '两组读者都坚持下来了。', url: 'https://example.org/field' },
    ],
  }));
  const plan = t.mock.fn(async () => ({ scope: 'current', discussion: 'reflect', queries: [] }));
  const queued = [];
  const deps = {
    store,
    companionSettings: settings,
    planIntent: plan,
    library: { info: async () => ({ id: 'book', title: '合成教材', kind: 'txt' }) },
    projects: { readPreferences: async () => ({ daily: true, inbox: false }) },
    publicWeb: { enabled: async () => true, search },
    sync: {
      enqueueDiscussion: (session, turn) => queued.push(structuredClone({ session, turn })),
      approve: t.mock.fn(() => 'job'),
    },
  };
  const host = createDiscussions(deps);
  const ask = async (options, text = question, retryOf, send = () => {}) => {
    const session = await host.ask(id, text, retryOf, send, new AbortController().signal, options);
    return session.turns.at(-1);
  };
  return { host, settings, settingsPath, store, id, calls, search, plan, ask, queued, deps };
}

test('六份角色档案支持新增和改名，设置重开生效，损坏或扩权参数不会静默启用来源', async (t) => {
  const f = await fixture(t, [initial]);
  const { profiles, preferences } = await f.settings.status();
  assert.equal(profiles.length, 6);
  assert.equal(preferences.defaultId, 'boyuan');
  assert.deepEqual(
    Object.entries(preferences.sources)
      .filter(([, allowed]) => allowed)
      .map(([k]) => k),
    ['current', 'shelf'],
  );
  const extended = registerCompanions(
    [...profiles, { id: 'extra', name: '合成', description: '验证扩展' }],
    (id) => ({ id, version: 2, sha256: '0'.repeat(64) }),
  );
  assert.equal(extended[6].promptId, 'companions.extra');
  assert.throws(() => registerCompanions([...profiles, profiles[0]]), /唯一/);
  assert.throws(() =>
    registerCompanions([...profiles, { id: 'unknown', name: '未注册', description: '缺少模板' }]),
  );
  await assert.rejects(f.settings.save({ ...preferences, web: true }), /请选择|请重新/);
  await assert.rejects(f.settings.save({ ...preferences, defaultId: 'invalid' }), /请重新/);
  const updated = {
    ...preferences,
    defaultId: 'qiuzhen',
    sources: { ...preferences.sources, inbox: true, daily: true },
  };
  await f.settings.save(updated);
  assert.deepEqual(await createCompanionSettings(f.settingsPath, roster).read(), updated);
  const turn = await f.ask();
  assert.equal(turn.speeches[0].name, '求真');
  assert.equal(f.plan.mock.calls[0].arguments[0].companions.preferences.sources.inbox, false);
  assert.equal(f.plan.mock.calls[0].arguments[0].companions.preferences.sources.daily, true);
  await writeFile(f.settingsPath, '{broken');
  const status = await f.settings.status();
  assert.match(status.error, /重新/);
  assert.equal(Object.values(status.preferences.sources).some(Boolean), false);
  await assert.rejects(f.ask(), /重新/);
  await f.settings.save(status.preferences);
  assert.deepEqual(await f.settings.read(), status.preferences);
  assert.equal(f.calls.length, 1);
});

test('伙伴、来源和讨论权限由宿主校验，非法请求不落盘、不付费', async (t) => {
  const f = await fixture(t);
  for (const input of [
    { ...pair, ids: ['mingbian'] },
    { ...pair, ids: ['mingbian', 'mingbian'] },
    { ...pair, ids: ['fake', 'wenchuan'] },
    { ...pair, sources: { daily: true } },
    { accept: randomUUID(), partnerId: 'fake' },
    { ids: [], mode: 'independent' },
    { ...pair, mode: 'auto' },
  ])
    await assert.rejects(f.ask(input));
  assert.equal((await f.store.read(f.id)).turns.length, 0);
  assert.equal(f.plan.mock.callCount(), 0);
  assert.equal(f.calls.length, 0);
});

test('邀请仅驻留本机，单击只请目标发言，不继承联网与再次邀请能力，归档范围冻结', async (t) => {
  const f = await fixture(t, [invite, web]);
  const turn = await f.ask();
  assert.equal(turn.state, 'complete', turn.error);
  assert.equal(turn.suggestion.partnerId, 'yanqiu');
  assert.equal(f.calls.length, 1);
  assert.ok(!JSON.stringify(f.queued).includes('辨清语境'));
  assert.equal((await f.store.read(f.id)).turns[0].suggestion, undefined);
  const proposal = await f.host.propose(f.id);
  await f.host.respondToProposal(f.id, proposal.proposal.id, true);
  const action = { accept: turn.id };
  await assert.rejects(f.ask({ ...action, query: '动机' }, ''), /失效/);
  const [a, b] = await Promise.allSettled([f.ask(action, ''), f.ask(action, '')]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'rejected');
  const next = a.value;
  assert.equal(next.state, 'complete', next.error);
  assert.equal(next.action, 'invite');
  assert.equal(next.speeches[0].partnerId, 'yanqiu');
  assert.equal(next.speeches[0].replyTo, turn.speeches[0].id);
  assert.equal(next.question, question);
  assert.equal(next.suggestion, undefined);
  assert.match(JSON.stringify(f.calls[1]), /辨清语境/);
  assert.match(JSON.stringify(f.calls[1]), /帮助同伴/);
  assert.equal(f.search.mock.callCount(), 0);
  await assert.rejects(f.ask(action, ''), /失效/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.queued.length, 2);
  assert.equal(f.deps.sync.approve.mock.calls[0].arguments[0].turns.length, 1);
});

test('拒绝、继续发送、重新打开、跨场景或讨论被更新后旧建议不得执行', async (t) => {
  const f = await fixture(t, [invite, invite, web, web, web, initial]);
  const one = await f.ask();
  assert.equal(f.host.dismiss(f.id, one.id), true);
  await assert.rejects(f.ask({ accept: one.id }, ''), /失效/);
  assert.equal((await f.ask()).suggestion, undefined);
  const action = async () => ({ accept: (await f.ask()).id, query: '动机实验' });
  const first = await action();
  const other = await f.store.create('other', { text: '', page: null });
  await assert.rejects(
    f.host.ask(other.id, '', undefined, () => {}, new AbortController().signal, first),
    /失效/,
  );
  await f.host.get(f.id);
  await assert.rejects(f.ask(first, ''), /失效/);
  const second = await action();
  await f.store.update(f.id, (s) =>
    s.turns.push({
      id: randomUUID(),
      state: 'complete',
      reply: '旧回答',
      question: '另一台设备的问题',
      sources: [],
    }),
  );
  await assert.rejects(f.ask(second, ''), /失效/);
  const third = await action();
  await f.ask();
  await assert.rejects(f.ask(third, ''), /失效/);
  assert.equal(f.search.mock.callCount(), 0);
  assert.equal(f.calls.length, 6);
});

test('只查屏幕批准的公开词，重检长历史和设备开关，不重写，加上网页依据回到原问题', async (t) => {
  const f = await fixture(t, [web, '我会收回之前的推断。两组读者都坚持下来了。[1]']);
  await f.store.update(f.id, (s) => {
    for (let index = 0; index < 8; index++)
      s.turns.push({
        id: randomUUID(),
        state: 'complete',
        question: index ? '旧问题' : '内部代号 RAVEN42',
        reply: '旧回答',
        sources: [],
      });
  });
  const turn = await f.ask({ ids: ['mingbian'], mode: 'independent' });
  assert.equal(turn.suggestion.kind, 'web');
  const accept = (query) => f.ask({ accept: turn.id, query }, '');
  await assert.rejects(accept('RAVEN42 研究'), /公开/);
  await assert.rejects(accept('https://private.example'), /公开/);
  f.deps.publicWeb.enabled = async () => false;
  await assert.rejects(accept('成就动机'), /不能联网/);
  assert.equal(f.search.mock.callCount(), 0);
  f.deps.publicWeb.enabled = async () => true;
  const answer = await accept('成就动机 长期坚持');
  assert.equal(answer.state, 'complete', answer.error);
  assert.equal(answer.action, 'web');
  assert.equal(answer.speeches[0].partnerId, 'mingbian');
  assert.equal(answer.question, question);
  assert.equal(answer.sources[0].number, 1);
  assert.match(answer.reply, /坚持下来了。\[1\]/);
  assert.equal(f.plan.mock.callCount(), 1);
  assert.deepEqual(
    f.search.mock.calls.map((c) => c.arguments[0]),
    ['成就动机 长期坚持'],
  );
  const input = JSON.parse(f.calls[1].at(-1).content);
  assert.equal(input.originalQuestion, question);
  assert.equal(input.previousAnswer, turn.reply);
  assert.ok(!JSON.stringify(f.calls[1]).includes('RAVEN42'));
  await assert.rejects(accept('新的问题'), /失效/);
  assert.equal(f.search.mock.callCount(), 1);
});

test('第二位断流后保留首答，重试只运行第二位，成功同伴和失败草稿都不进入独答', async (t) => {
  const f = await fixture(t, ['【推论】首先区分两个概念。', null, '【假设】我有另一种理解。']);
  const first = await f.ask(pair);
  assert.equal(first.state, 'failed');
  assert.deepEqual(
    first.speeches.map((s) => s.state),
    ['complete', 'failed', 'pending', 'pending'],
  );
  assert.match(first.reply, /首先区分/);
  const retried = await f.ask(undefined, question, first.id);
  assert.equal(retried.state, 'complete', retried.error);
  assert.equal(retried.retryOf, first.id);
  assert.equal(retried.retrySpeech, first.speeches[1].id);
  assert.deepEqual(
    retried.speeches.map((s) => s.partnerId),
    ['mingbian'],
  );
  assert.ok(!JSON.stringify(f.calls.at(-1)).includes('首先区分'));
  await assert.rejects(f.ask(undefined, question, first.id), /已经重试/);
  assert.equal(f.calls.length, 3);
  assert.equal(f.queued.length, 2);
});

test('交叉回应取消后可单独重试，首答冻结且不读取后来追加的轮次', async (t) => {
  const f = await fixture(t, [initial, '【假设】试着想象一次没人看到的辅导。', '【推论】这和自我期待有关。']);
  let stopped = false;
  const first = await f.ask(pair, question, undefined, (event) => {
    if (!stopped && event.turn?.speeches?.[2]?.state === 'streaming') {
      stopped = true;
      f.host.cancel(f.id);
    }
  });
  assert.equal(first.state, 'cancelled');
  assert.deepEqual(
    first.speeches.map((s) => s.state),
    ['complete', 'complete', 'cancelled', 'pending'],
  );
  assert.equal(f.calls.length, 2);
  await f.store.update(f.id, (s) =>
    s.turns.push({
      id: randomUUID(),
      question: '后来的问题',
      reply: '后来的评论',
      state: 'complete',
      sources: [],
    }),
  );
  const response = await f.ask(undefined, question, first.id);
  assert.equal(response.state, 'complete', response.error);
  assert.equal(response.speeches.length, 1);
  assert.equal(response.speeches[0].phase, 'response');
  assert.equal(response.speeches[0].replyTo, first.speeches[1].id);
  assert.equal(f.calls.length, 3);
  const data = JSON.parse(f.calls.at(-1).at(-1).content);
  assert.deepEqual(
    data.firstRound.map((s) => s.text),
    first.speeches.slice(0, 2).map((s) => s.text),
  );
  assert.ok(!JSON.stringify(f.calls[2]).includes('后来的'));
  assert.equal(f.queued.length, 2);
});

test('重启只标记未完发言，不自动续跑，保留已落盘段落，旧式问答继续可读', async (t) => {
  const f = await fixture(t, [initial]);
  const old = {
    id: randomUUID(),
    question: '以前问过什么',
    reply: '以前的判断',
    state: 'complete',
    sources: [],
  };
  const half = {
    id: randomUUID(),
    question,
    reply: '**旧署名**\n\n原有段落',
    state: 'streaming',
    sources: [],
    speeches: [
      {
        id: randomUUID(),
        partnerId: 'mingbian',
        name: '旧署名',
        text: '原有段落',
        phase: 'first',
        state: 'streaming',
        version: 1,
      },
    ],
  };
  await f.store.update(f.id, (s) => s.turns.push(old, half));
  const reopened = await createDiscussions(f.deps).get(f.id);
  assert.deepEqual(reopened.turns[0], old);
  assert.equal(reopened.turns[1].state, 'interrupted');
  assert.equal(reopened.turns[1].speeches[0].state, 'interrupted');
  assert.equal(reopened.turns[1].speeches[0].text, '原有段落');
  assert.equal(f.calls.length, 0);
  const next = await f.ask();
  assert.equal(next.state, 'complete', next.error);
  assert.match(JSON.stringify(f.calls[0]), /以前的判断/);
  assert.ok(!JSON.stringify(f.calls[0]).includes('原有段落'));
  assert.equal((await f.store.read(f.id)).turns[1].speeches[0].name, '旧署名');
});

test('已接受的联网建议失败后不能通过重试继承联网授权', async (t) => {
  const f = await fixture(t, [web, null]);
  const first = await f.ask();
  const failed = await f.ask({ accept: first.id, query: first.suggestion.query }, '');
  assert.equal(failed.state, 'failed');
  await assert.rejects(f.ask(undefined, question, failed.id), /联网许可/);
  assert.equal(f.search.mock.callCount(), 1);
  assert.equal(f.calls.length, 2);
});

test('直接要求查网的发言重试需要本次明确授权，普通重试不能顺带联网', async (t) => {
  const f = await fixture(t, [null, '两组读者都坚持下来了。[1]']);
  const text = '请只联网查成就动机';
  f.plan.mock.mockImplementation(async () => ({
    scope: 'current',
    queries: [{ aspect: '动机', localQuery: '成就动机', webQuery: '成就动机' }],
  }));
  const first = await f.ask({ ids: ['qiuzhen'], mode: 'independent' }, text);
  assert.equal(first.state, 'failed');
  assert.equal(first.webRequested, true);
  await assert.rejects(f.ask(undefined, text, first.id), /重新同意联网/);
  assert.equal(f.search.mock.callCount(), 1);
  const retried = await f.ask({ retryWeb: true }, text, first.id);
  assert.equal(retried.state, 'complete', retried.error);
  assert.equal(retried.speeches[0].partnerId, 'qiuzhen');
  assert.equal(f.search.mock.callCount(), 2);
  await assert.rejects(f.ask({ retryWeb: true }, text), /检查阅读伙伴/);
});

test('交换两位点名顺序后，相同输入给同一伙伴的上下文不变，独答总共各一次', async (t) => {
  const f = await fixture(t, [initial, '【假设】反过来想。', '【假设】换一种经验。', initial]);
  const ids = ['wenchuan', 'mingbian'];
  const a = await f.ask({ ids, mode: 'independent' });
  const { id } = await f.store.create('book', { scope: 'selection', text: '知足者富。', page: null });
  const reverse = ids.toReversed();
  const b = (
    await f.host.ask(id, question, undefined, () => {}, new AbortController().signal, {
      ids: reverse,
      mode: 'independent',
    })
  ).turns[0];
  assert.equal(a.state, 'complete', a.error);
  assert.equal(b.state, 'complete', b.error);
  assert.deepEqual(
    a.speeches.map((s) => s.partnerId),
    ids,
  );
  assert.deepEqual(
    b.speeches.map((s) => s.partnerId),
    reverse,
  );
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.calls[0], f.calls[3]);
  assert.deepEqual(f.calls[1], f.calls[2]);
  assert.equal(f.plan.mock.callCount(), 2);
});
