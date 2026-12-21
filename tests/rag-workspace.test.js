import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPersonalRag } from '../src/main/bootstrap/personal-rag.js';
import { connectWorkspace } from '../src/main/bootstrap/workspace.js';
import { hash } from '../src/main/infrastructure/rag-catalog.ts';
import { configuration } from '../src/main/infrastructure/rag-http.ts';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';
import { createLibrary } from '../src/main/library.js';
import { createDiscussionQuality } from '../src/main/application/discussion-quality.ts';
import { createQualityFiles } from '../src/main/infrastructure/discussion-quality.ts';

const localFetch = globalThis.fetch;
const secret = () => randomBytes(32).toString('base64url');
async function setup(t, services = {}) {
  const home = await mkdtemp('/tmp/reading-091-');
  const cloudRoot = join(home, 'cloud');
  const catalog = join(cloudRoot, 'books-v1');
  const file = join(home, 'config.json');
  const phone = secret(),
    tablet = secret(),
    old = secret(),
    session = randomUUID();
  const cfg = {
    home,
    cloudRoot,
    projectRoot: home,
    port: 0,
    devices: [phone, tablet, old].map((token, i) => ({
      id: 'device' + i,
      tokenHash: hash(token),
      documents: [],
      projects: [],
      ...(i < 2 && { personal: true }),
    })),
  };
  const save = () => writeFile(file, JSON.stringify(cfg), { mode: 0o600 });
  await save();
  const library = createLibrary(join(home, 'library'));
  const txt = join(home, '书.txt');
  await writeFile(txt, '只选这句话。其他内容哨兵。');
  const { item } = await library.addFile(txt);
  const { id, kind, title, importedAt: created } = item;
  await mkdir(join(catalog, 'excluded'), { recursive: true });
  await writeFile(
    join(catalog, 'catalog.json'),
    JSON.stringify({ version: 1, books: [{ id, kind, title, created, size: 12, rag: hash('fixture') }] }),
  );
  const store = createDiscussionStore(join(home, 'discussions'));
  const companionSettings = {
    read: async () => ({ defaultId: 'wenchuan', sources: {} }),
    status: () => ({
      preferences: { defaultId: 'wenchuan' },
      profiles: [{ id: 'wenchuan', name: '问川', description: '合成', soul: 'private' }],
    }),
  };
  const discussions = createDiscussions({ library, store, companionSettings, ...services });
  const quality = createDiscussionQuality(store, createQualityFiles(join(home, 'discussion-quality')));
  const close = await connectWorkspace(file, home, { companionSettings, discussions, quality, ...services });
  const server = await startPersonalRag(file);
  t.after(async () => {
    await server.close();
    close();
    await rm(home, { recursive: true, force: true });
  });
  async function call(method, args = [], token = phone, options = {}) {
    const requestId = randomUUID();
    const response = await localFetch(server.origin + '/v1/workspace', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, args, session, requestId, ...options }),
    });
    const body = await response.json();
    if (response.ok) assert.equal(body.requestId, options.requestId ?? requestId);
    return { code: response.status, ...body };
  }
  return { call, id, store, phone, tablet, old, cfg, save, catalog, origin: server.origin };
}

test('091 旧设备、未定义操作、越界参数与重复请求在进入业务前停止', async (t) => {
  let opened = 0;
  const f = await setup(t, {
    vault: {
      open: () => {
        opened++;
        return { rows: ['原文'.repeat(100000)] };
      },
    },
  });
  assert.equal((await f.call('vault:open', [], f.old)).code, 403);
  assert.equal((await f.call('vault:open', [], secret())).code, 401);
  for (const [method, args] of [
    ['vault:open', [1]],
    ['settings:model', []],
    ['discussion:remove', [randomUUID()]],
    ['__proto__', []],
    ['discussion:create', [f.id, { scope: 'document', text: 'extra' }]],
  ]) {
    assert.equal((await f.call(method, args)).code, 400);
  }
  const requestId = randomUUID();
  const result = await f.call('vault:open', [], f.tablet, { requestId });
  assert.equal(result.value.rows[0].length, 200000);
  assert.equal((await f.call('vault:open', [], f.tablet, { requestId })).code, 409);
  assert.equal(opened, 1);
  const profiles = await f.call('settings:companions');
  assert.equal(profiles.value.profiles[0].soul, undefined);
  assert.equal((await f.call('vault:open', [], f.phone, { session: '../bad' })).code, 400);
  f.cfg.devices[0].documents.push(f.id);
  assert.equal(configuration.safeParse(f.cfg).success, false);
});

test('091 同一套模型和检索从手机接到平板，限制新增查阅、不重复生成与同步', async (t) => {
  const old = process.env;
  process.env = {
    ...old,
    DEEPSEEK_API_KEY: 'offline-test',
    DEEPSEEK_BASE_URL: 'https://reading.invalid',
    READING_LANGSMITH_MODE: 'off',
  };
  t.after(() => {
    process.env = old;
  });
  const requests = [],
    frozen = [],
    sync = [],
    lookups = [];
  const responses = [
    {
      tool_calls: [
        { index: 0, id: 'call1', function: { name: 'list', arguments: JSON.stringify({ source: 'work' }) } },
      ],
    },
    { content: '先看注册。' },
    { content: '接着讨论。' },
  ];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://reading.invalid/chat/completions');
    requests.push(JSON.parse(init.body));
    const delta = responses.shift();
    const packet = { choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] };
    return new Response('data: ' + JSON.stringify(packet) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const f = await setup(t, {
    projects: {
      connected: () => true,
      search: async (q) => {
        lookups.push(q);
        return {
          projectCount: 1,
          hits: [
            {
              kind: 'project',
              title: '合成项目',
              text: '内部资料哨兵',
              path: '10-Projects/合成/说明.md',
              locator: 'L1-L3',
            },
          ],
        };
      },
    },
    sync: {
      enqueueDiscussion: (_, turn) => sync.push(turn.id),
      status: () => ({ enabled: true, viewpointsFolder: '20-Areas/观点' }),
      approve(snapshot) {
        frozen.push(snapshot);
        return hash('job');
      },
    },
  });
  const created = await f.call('discussion:create', [
    f.id,
    { scope: 'selection', text: '只选这句话。', start: 0, end: 6, highlighted: true },
  ]);
  assert.ok(created.value);
  const id = created.value.id;
  const options = { ids: ['wenchuan'], mode: 'independent' };
  const answer = await f.call('discussion:ask', [id, '看看我手头的项目该怎么改', null, options]);
  assert.equal(answer.value.turns[0].state, 'complete');
  assert.equal(answer.value.turns[0].agentVersion, 1);
  assert.equal(lookups.length, 1);
  assert.match(JSON.stringify(requests[1].messages), /内部资料哨兵/);
  assert.doesNotMatch(JSON.stringify(answer), /内部资料哨兵|localHistory|offline-test/);
  assert.equal((await f.call('discussion:get', [id], f.tablet)).value.turns[0].id, answer.value.turns[0].id);
  const offer = (await f.call('discussion:propose', [id])).value.proposal;
  assert.equal(offer.through, answer.value.turns[0].id);
  assert.equal(offer.folder, '20-Areas/观点');
  assert.equal(offer.enabled, true);
  const next = await f.call('discussion:ask', [id, '只看划线，接着上次说', null, options], f.tablet);
  assert.equal(next.value.turns.length, 2);
  assert.match(JSON.stringify(requests.at(-1).messages), /先看注册/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /其他内容哨兵/);
  assert.equal(lookups.length, 1);
  assert.equal(requests.length, 3);
  assert.equal(sync.length, 2);
  assert.equal((await f.store.read(id)).turns.length, 2);
  assert.equal(frozen.length, 0);
  for (const device of [f.tablet, f.phone]) {
    const accepted = await f.call('discussion:respond', [id, offer.id, true], device);
    assert.equal(accepted.value.proposal.state, 'approved');
  }
  assert.deepEqual(
    frozen.map((s) => s.turns.map((turn) => turn.id)),
    [[offer.through]],
  );
  await writeFile(join(f.catalog, 'excluded', f.id + '.json'), '{}');
  assert.ok((await f.call('discussion:get', [id])).message);
  assert.ok((await f.call('discussion:ask', [id, '再问一次', null, options])).message);
  assert.equal(requests.length, 3);
});

test('091 联网建议只在原页面返回，修改搜索词后只接受一次', async (t) => {
  const id = randomUUID(),
    turn = randomUUID(),
    accepted = [];
  const suggestion = { kind: 'web', query: '公开词', reason: '需要核对' };
  const session = { id, turns: [{ id: turn, question: '版本', reply: '建议核对', sources: [], suggestion }] };
  const f = await setup(t, {
    discussions: {
      get: async () => session,
      async ask(_id, _prompt, _retry, _send, _signal, options) {
        if (!options?.accept) return session;
        accepted.push(options);
        return { ...session, turns: [...session.turns, { id: randomUUID(), reply: '已查阅' }] };
      },
    },
  });
  session.document = f.id;
  const initial = await f.call('discussion:ask', [id, '版本', null, null]);
  assert.deepEqual(initial.value.turns[0].suggestion, suggestion);
  assert.equal((await f.call('discussion:get', [id])).value.turns[0].suggestion, undefined);
  const options = { accept: turn, query: '修订的公开词' };
  const args = [id, '', null, options];
  assert.ok((await f.call('discussion:ask', args, f.tablet)).message);
  assert.ok((await f.call('discussion:ask', args, f.phone, { session: randomUUID() })).message);
  assert.equal(accepted.length, 0);
  assert.equal((await f.call('discussion:ask', args)).value.turns.length, 2);
  assert.ok((await f.call('discussion:ask', args)).message);
  assert.deepEqual(accepted, [options]);
});

test('091 设备撤回长请求会中止 Mac 生成，不能由另一台设备代为取消', { timeout: 10000 }, async (t) => {
  const entered = Promise.withResolvers(),
    stopped = Promise.withResolvers();
  const requestId = randomUUID();
  const f = await setup(t, {
    writing: {
      async ask(_input, _update, signal) {
        signal.addEventListener('abort', () => stopped.resolve(), { once: true });
        entered.resolve();
        await stopped.promise;
        signal.throwIfAborted();
      },
    },
  });
  const pending = f.call('writing:ask', [{ id: randomUUID() }], f.phone, { requestId });
  await entered.promise;
  const cancel = (token) =>
    localFetch(f.origin + '/v1/cancel', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId }),
    });
  assert.equal((await cancel(f.tablet)).status, 404);
  assert.equal((await cancel(f.phone)).status, 200);
  assert.equal((await pending).code, 499);
  await stopped.promise;
});

test('091 预览、生成进度和取消按设备与页面隔离，撤销后不交付迟到内容', async (t) => {
  const entered = Promise.withResolvers(),
    stop = Promise.withResolvers();
  const id = randomUUID(),
    ticket = randomUUID();
  let commits = 0;
  const f = await setup(t, {
    writing: {
      preview: () => ({ token: ticket }),
      publish: () => {
        commits++;
        return {};
      },
      async ask(input, update, signal) {
        update({ reply: '部分', trace: 'private' });
        entered.resolve();
        await stop.promise;
        signal.throwIfAborted();
        return 'late';
      },
      cancel: () => stop.resolve(),
    },
  });
  await f.call('writing:preview', [id, 1]);
  assert.ok((await f.call('writing:publish', [ticket], f.tablet)).message);
  assert.ok((await f.call('writing:publish', [ticket], f.phone, { session: randomUUID() })).message);
  assert.equal(commits, 0);
  await f.call('writing:publish', [ticket]);
  assert.equal(commits, 1);
  const answer = f.call('writing:ask', [{ id }]);
  await entered.promise;
  assert.deepEqual((await f.call('writing:progress', [id])).value, { reply: '部分' });
  assert.equal((await f.call('writing:progress', [id], f.tablet)).value, null);
  assert.ok((await f.call('writing:cancel', [id], f.tablet)).message);
  f.cfg.devices.shift();
  await f.save();
  stop.resolve();
  const result = await answer;
  assert.ok([401, 403].includes(result.code));
  assert.ok(!result.value);
});

test('091 云端乱序合并改变核对范围后须重新提议，正常追加仍可按原范围确认', async (t) => {
  let approvals = 0;
  const f = await setup(t, {
    sync: {
      status: () => ({ enabled: true, viewpointsFolder: '20-Areas/观点' }),
      approve: () => ++approvals,
    },
  });
  const { id, anchor } = (await f.call('discussion:create', [f.id, { scope: 'document' }])).value;
  const merge = (day) =>
    f.store.mergeCloudTurn(f.id, id, anchor, {
      id: randomUUID(),
      createdAt: '2026-12-' + day + 'T00:00:00Z',
      state: 'complete',
      question: '问题',
      reply: '回答',
    });
  await merge(15);
  const { proposal } = (await f.call('discussion:propose', [id])).value;
  await merge(16);
  assert.equal((await f.store.read(id)).proposal.id, proposal.id);
  await merge(14);
  assert.equal((await f.store.read(id)).proposal, undefined);
  assert.ok((await f.call('discussion:respond', [id, proposal.id, true])).message);
  assert.equal(approvals, 0);
  assert.equal((await f.store.read(id)).turns.length, 3);
});

test('091 单条和整场标注只归属原讨论，阻止旧版本覆盖、超范围查阅和撤权后的编辑', async (t) => {
  const f = await setup(t);
  const { id, anchor } = (await f.call('discussion:create', [f.id, { scope: 'document' }])).value;
  const turn = randomUUID(),
    speech = randomUUID();
  await f.store.mergeCloudTurn(f.id, id, anchor, {
    id: turn,
    createdAt: '2026-12-20T00:00:00Z',
    state: 'complete',
    question: '问答哨兵',
    reply: '回答哨兵',
    speeches: [{ id: speech, state: 'complete', text: '发言哨兵' }],
  });
  const target = turn + '/' + speech;
  const rate = (command, device) => f.call('discussion:rate', [id, command], device);
  const single = {
    type: 'save',
    revision: 0,
    target,
    rating: '有帮助',
    reasons: ['讲清了原文'],
    note: '标注哨兵',
  };
  const overall = { ...single, target: 'all', range: [target], reasons: [], revision: 1 };
  const initial = (await f.call('discussion:quality', [id])).value;
  assert.equal(initial.revision, 0);
  assert.ok(initial.singleReasons.includes('讲清了原文'));
  assert.equal((await rate(single)).value.revision, 1);
  assert.ok((await rate(single, f.tablet)).message);
  assert.ok((await rate({ ...overall, range: [turn] }, f.tablet)).message);
  const saved = (await rate(overall, f.tablet)).value;
  assert.deepEqual(saved.entries[1].scope, { round: 1, replies: 1 });
  assert.deepEqual((await f.call('discussion:quality', [id])).value, saved);
  assert.doesNotMatch(JSON.stringify(saved), /问答哨兵|回答哨兵|发言哨兵/u);
  assert.doesNotMatch(JSON.stringify(await f.call('discussion:get', [id])), /标注哨兵/u);
  assert.equal((await f.call('quality:read', [{ document: f.id, session: id }])).code, 400);
  assert.equal((await rate({ type: 'remove', revision: 2, target })).value.entries.length, 1);
  await writeFile(join(f.catalog, 'excluded', f.id + '.json'), '{}');
  assert.ok((await f.call('discussion:quality', [id])).message);
  assert.ok((await rate({ type: 'remove', revision: 3, target: 'all' })).message);
});

test('091 独立查原文自动跟随本人书架，保留排除范围', async (t) => {
  const f = await setup(t);
  const result = await localFetch(f.origin + '/v1/collections', {
    headers: { Authorization: 'Bearer ' + f.phone },
  });
  // The synthetic shelf has no index. A visible book must trigger an index check.
  assert.equal(result.status, 409);
  await writeFile(join(f.catalog, 'excluded', f.id + '.json'), '{}');
  const after = await localFetch(f.origin + '/v1/collections', {
    headers: { Authorization: 'Bearer ' + f.phone },
  });
  assert.deepEqual((await after.json()).books, []);
});
