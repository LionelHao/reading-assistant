import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionQuality } from '../src/main/application/discussion-quality.ts';
import { createQualityFiles } from '../src/main/infrastructure/discussion-quality.ts';
import { sourceAccess, highlightService } from '../src/main/bootstrap/highlights.js';
import { checkWorkspaceRequest } from '../src/main/application/workspace.ts';
import { workspaceActions } from '../src/main/bootstrap/workspace.js';
import { createWritingService } from '../src/main/application/writing-service.ts';
import { openWritingDatabase } from '../src/main/infrastructure/writing-database.ts';
import { destination } from '../src/main/domain/highlights.ts';
import { createLibrary } from '../src/main/library.js';
import { createCloudShelf } from '../src/main/icloud-shelf.js';

const document = 'a'.repeat(64);
const part = (text, start = 0) => ({ text, start, end: start + text.length });
const defaultMark = {
  kind: 'book',
  title: '书',
  sourceId: document,
  color: 'yellow',
  parts: [part('黄昏来信')],
};
const draft = (refs, overrides = {}) => ({
  route: 'auto',
  scope: 'selection',
  device: 'Mac',
  refs: refs.map((markId) => ({ markId })),
  question: '谁先开口？',
  ...overrides,
});
async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'reading-highlight-'));
  const store = createDiscussionStore(join(home, 'discussions'));
  const files = createQualityFiles(join(home, 'quality'));
  const writingDB = openWritingDatabase(join(home, 'writing.sqlite3'));
  const items = [
    { id: document, title: '书', kind: 'txt' },
    { id: 'b'.repeat(64), title: 'PDF', kind: 'pdf' },
  ];
  const library = {
    list: async () => ({ items }),
    info: async (id) => items.find((i) => i.id === id),
    text: async (id) => ({
      item: items.find((i) => i.id === id),
      body: { text: '黄昏来信不会给模型的邻段', pages: ['信纸', '2\n折痕', '灯火'] },
    }),
  };
  const companionSettings = { read: async () => ({ defaultId: 'boyuan' }) };
  const calls = [],
    writes = [],
    published = [];
  const sync = {
    isDiscussionDeleted: () => false,
    withdrawnPaths: () => [],
    enqueueDiscussion: (...args) => published.push(args),
    removeDiscussion: (id) => store.remove(id),
  };
  const notes = new Map([['notes/一.md', { oid: 'v1', raw: '保密的私人摘录' }]]);
  const vault = { noteForHighlight: (path) => (notes.has(path) ? { path, ...notes.get(path) } : undefined) };
  const access = sourceAccess({ sync, store, library, vault, getWriting: () => writing });
  const writing = createWritingService({
    store: writingDB,
    highlightAccess: access,
    publication: { close() {} },
    partner: () => ({ version: 1, name: '博远', soul: '测试' }),
    current: async (x) => x.map(() => true),
    generate: async (data) => {
      writes.push(data);
      return { text: '写作回答', truncated: false };
    },
  });
  const discussions = createDiscussions({
    store,
    library,
    sync,
    companionSettings,
    projects: {},
    shelf: {},
    highlightAccess: access,
  });
  const generate = () =>
    highlightService({ home, store, discussions, writing, access, companionSettings, library });
  const api = generate();
  const env = process.env;
  process.env = {
    ...env,
    DEEPSEEK_BASE_URL: 'https://reading.invalid',
    DEEPSEEK_API_KEY: 'synthetic-test',
    READING_LANGSMITH_MODE: 'off',
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://reading.invalid/chat/completions');
    calls.push(JSON.parse(init.body));
    return new Response(
      'data: ' +
        JSON.stringify({
          choices: [{ delta: { content: '隔离回答' + calls.length }, finish_reason: 'stop' }],
        }) +
        '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  t.after(async () => {
    process.env = env;
    writing.close();
    await rm(home, { recursive: true, force: true });
  });
  const change = (cmd) => api.change(cmd);
  const mark = async (input = {}) =>
    (await change({ type: 'mark', mark: { ...defaultMark, ...input } })).savedId;
  const save = async (draft) => {
    const result = await change({ type: 'draft', draft });
    return result.drafts.find((d) => d.id === result.savedId);
  };
  const send = async (d) => api.ask({ id: d.id, revision: d.revision });
  return {
    home,
    api,
    generate,
    store,
    calls,
    writes,
    published,
    notes,
    mark,
    save,
    send,
    change,
    writing,
    quality: createDiscussionQuality(store, files, writing.qualityRounds),
  };
}

test('101 · independent highlights, colour, PDF ranges, scoped crops and cancellation survive restart', async (t) => {
  const f = await setup(t);
  const id = await f.mark({ thought: '我想起一封信' });
  assert.equal(await f.mark(), id);
  await f.change({ type: 'color', color: { id: 'blue', name: '待查', hex: '#3456ef' } });
  await f.change({ type: 'paint', ids: [id], color: 'blue' });
  const pdf = {
    sourceId: 'b'.repeat(64),
    parts: [
      { ...part('信纸'), page: 1 },
      { ...part('折痕', 2), page: 2 },
      { ...part('灯火'), page: 3 },
    ],
  };
  await f.mark(pdf);
  await assert.rejects(f.mark({ ...pdf, parts: [{ ...part('错文'), page: 2 }] }));
  await assert.rejects(f.mark({ parts: [part('黄昏', 99)] }));
  await assert.rejects(f.save(draft([], { refs: [{ markId: id, parts: [part('来信', 1)] }] })));
  const d = await f.save(draft([], { refs: [{ markId: id, parts: [part('来信', 2)] }] }));
  await f.change({ type: 'remove', ids: [id], keepThought: true });
  const a = await f.generate().read();
  assert.equal(a.marks.find((m) => m.id === id).retired, true);
  assert.equal(a.marks.find((m) => m.thoughtOnly).thought, '我想起一封信');
  assert.equal(a.colors.at(-1).name, '待查');
  assert.deepEqual(a.drafts[0].refs, d.refs);
  assert.equal(f.calls.length, 0);
  const sent = await f.send(d);
  assert.equal(sent.threads[0].turns[0].refs[0].parts[0].text, '来信');
  assert.equal(
    sent.marks.some((m) => m.retired),
    false,
  );
  assert.equal(sent.threads[0].turns[0].state, 'complete');
  assert.doesNotMatch(JSON.stringify(f.calls), /黄昏|我想起一封信|不会给模型的邻段/u);
});

test('101 · mixed private citation, join and strict single turn, clean fork and follow-up use actual model transport', async (t) => {
  const f = await setup(t);
  const a = await f.mark();
  const b = await f.mark({
    kind: 'note',
    sourceId: 'notes/一.md',
    version: 'v1',
    parts: [part('保密的私人摘录')],
  });
  const sent = await f.send(await f.save(draft([a, b], { question: '旧场问题' })));
  const threadId = sent.sentId;
  assert.equal(sent.threads[0].private, true);
  assert.equal(sent.threads[0].route, '多来源讨论');
  assert.equal(sent.threads[0].turns[0].state, 'complete');
  assert.match(JSON.stringify(f.calls[0]), /保密的私人摘录/);
  const kept = await f.save(draft([b], { threadId, question: '我留下的私人草稿' }));
  await f.send(await f.save(draft([a], { threadId, scope: 'only' })));
  assert.doesNotMatch(JSON.stringify(f.calls[1]), /保密的私人摘录|旧场问题|隔离回答1/);
  await f.send(await f.save(draft([], { threadId })));
  assert.match(JSON.stringify(f.calls[2]), /旧场问题/);
  const clean = await f.send(
    await f.save(draft([a], { route: 'fork', scope: 'normal', question: '新一场的开头' })),
  );
  assert.notEqual(clean.sentId, threadId);
  assert.equal(clean.drafts[0].id, kept.id);
  await f.send(await f.save(draft([], { threadId: clean.sentId, scope: 'normal' })));
  assert.match(JSON.stringify(f.calls[4]), /新一场的开头/);
  assert.doesNotMatch(JSON.stringify(f.calls.slice(3)), /旧场问题|保密的私人摘录|私人草稿|隔离回答1/);
  // Same-session recall only consults the already approved turns. A strict turn and a fresh fork have none.
  for (const i of [0, 1, 3]) assert.equal(f.calls[i].tools?.length ?? 0, 0);
  for (const i of [2, 4])
    assert.deepEqual(
      f.calls[i].tools?.map((tool) => tool.function.name),
      ['recall'],
    );
  assert.equal(f.published.length, 0);
  f.notes.set('notes/一.md', { oid: 'v2', raw: '替换正文' });
  await assert.rejects(f.send(kept), /失效/);
  assert.equal(f.calls.length, 5);
});

test('101 · paired relay, racing revisions, duplicate submit, remove and recover book', async (t) => {
  const f = await setup(t);
  const id = await f.mark();
  const first = await f.save(draft([id]));
  const call = workspaceActions({ highlights: f.api }, async () => {});
  const bridge = (method, args) =>
    call(
      'paired',
      checkWorkspaceRequest({ requestId: randomUUID(), session: randomUUID(), method, args }),
      new AbortController().signal,
    );
  const [one, two] = await Promise.all(
    ['iPhone', 'iPad'].map((device) =>
      bridge('highlights:change', [
        { type: 'draft', draft: { ...draft([id]), id: first.id, revision: 1, device } },
      ]),
    ),
  );
  assert.notEqual(one.value.savedId, two.value.savedId);
  assert.equal((await bridge('highlights:read', [])).value.drafts.length, 2);
  assert.throws(() =>
    checkWorkspaceRequest({
      requestId: randomUUID(),
      session: randomUUID(),
      method: 'highlights:change',
      args: [{ type: 'mark', mark: { ...defaultMark, hidden: true } }],
    }),
  );
  await f.api.detach(document, true);
  assert.equal((await f.api.read()).marks[0].detached, true);
  await f.api.restore(document);
  assert.equal((await f.api.read()).marks[0].detached, undefined);
  const current = one.value.drafts.find((d) => d.id === one.value.savedId);
  const results = await Promise.allSettled([f.send(current), f.send(current)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(f.calls.length, 1);
  await assert.rejects(f.send(current));
  assert.equal(f.calls.length, 1);
});

test('101 · manuscript scope, frozen per-thread quality and handoff to original writing service', async (t) => {
  const f = await setup(t);
  const w = f.writing.create({ title: '门外' });
  const work = f.writing.edit({
    id: w.id,
    title: w.title,
    version: w.version,
    body: '门外有人，不可发送的原稿',
    checkpoint: true,
  });
  const a = await f.mark();
  const b = await f.mark({
    kind: 'work',
    sourceId: w.id,
    version: String(work.version),
    parts: [part('门外有人')],
  });
  const local = await f.send(await f.save(draft([a, b])));
  const thread = local.threads.find((r) => r.id === local.sentId);
  assert.equal(thread.workId, w.id);
  assert.equal(thread.route, '局部讨论');
  const owner = { highlight: thread.id };
  await f.quality.change(owner, {
    type: 'save',
    target: 'all',
    revision: 0,
    rating: '有帮助',
    note: '',
    reasons: [],
    range: [thread.turns[0].id],
  });
  const later = await f.send(await f.save(draft([a], { threadId: thread.id })));
  assert.equal(later.threads.find((r) => r.id === thread.id).route, '局部讨论');
  assert.equal((await f.quality.read(owner)).entries[0].scope.round, 1);
  assert.equal((await f.quality.read({ work: w.id })).entries.length, 0);
  const full = await f.send(await f.save(draft([a, b], { route: 'full', workId: w.id, scope: 'only' })));
  assert.equal(full.sentId, w.id);
  assert.equal(f.writing.get(w.id).turns.length, 1);
  assert.equal(f.writes[0].body, '');
  assert.equal(f.writes[0].title, '');
  assert.match(f.writes[0].selection, /门外有人/);
  assert.doesNotMatch(f.writes[0].selection, /不可发送的原稿/);
  assert.equal(
    destination('auto', [
      { kind: 'work', sourceId: '1' },
      { kind: 'work', sourceId: '2' },
    ]).route,
    '跨稿对照',
  );
  assert.equal(
    destination('auto', [
      { kind: 'book', sourceId: '1' },
      { kind: 'book', sourceId: '2' },
    ]).route,
    '跨书讨论',
  );
});

test('101 · Mac local removal leaves previously published book on other devices until explicitly excluded', async (t) => {
  const f = await setup(t);
  const library = createLibrary(join(f.home, 'lib'));
  const source = join(f.home, 'test.txt');
  await writeFile(source, '云端书架的原本');
  const { item } = await library.addFile(source);
  const cloud = join(f.home, 'cloud');
  const shelf = createCloudShelf(cloud, library, f.store);
  await shelf.refresh();
  await library.remove(item.id, true);
  await shelf.refresh();
  const catalog = async () =>
    JSON.parse(await readFile(join(cloud, 'books-v1', 'catalog.json'), 'utf8')).books;
  assert.equal((await library.list()).items.length, 0);
  assert.equal((await catalog())[0].id, item.id);
  await writeFile(join(cloud, 'books-v1', 'excluded', item.id + '.json'), '{}');
  await shelf.refresh();
  assert.equal((await catalog()).length, 0);
});

test('101 · the saved question pins the original selection and attached thought through later edits', async (t) => {
  const f = await setup(t);
  const id = await f.mark({ thought: '当时想到的事' });
  const d = await f.save(draft([], { refs: [{ markId: id, withThought: true }] }));
  await f.mark({ id, parts: [part('黄昏')], thought: '稍后改写的想法' });
  const { drafts, marks } = await f.generate().read();
  assert.equal(marks[0].parts[0].text, '黄昏');
  assert.equal(drafts[0].refs[0].parts[0].text, '黄昏来信');
  assert.equal(drafts[0].refs[0].pinnedThought, '当时想到的事');
  const sent = await f.send(d);
  assert.equal(sent.threads[0].turns[0].refs[0].thought, '当时想到的事');
  assert.match(JSON.stringify(f.calls), /黄昏来信/);
  assert.doesNotMatch(JSON.stringify(f.calls), /稍后改写/);
});

test('101 · an existing reading thread retains its identity and a deleted speech cannot be recovered via a draft', async (t) => {
  const f = await setup(t);
  const legacy = await f.store.create(document, { scope: 'document', text: '', page: null, scroll: 0 });
  const id = await f.mark();
  const existing = await f.send(await f.save(draft([id], { threadId: legacy.id })));
  assert.equal(existing.sentId, legacy.id);
  assert.equal((await f.store.read(legacy.id)).turns[0].personalHighlights.refs[0].markId, id);
  const fresh = await f.send(await f.save(draft([id], { route: 'fork' })));
  const thread = fresh.threads.find((t) => t.id === fresh.sentId);
  const source = { sourceId: thread.id, turnId: thread.turns[0].id };
  const mine = await f.mark({ ...source, kind: 'mine', author: '我', parts: [part('谁先')] });
  const reply = await f.mark({ ...source, kind: 'reply', author: '伙伴', parts: [part('隔离回答')] });
  const pending = await f.save(draft([mine, reply]));
  const removed = await f.change({ type: 'deleteThread', id: thread.id });
  for (const mid of [mine, reply]) {
    const mark = removed.marks.find((m) => m.id === mid);
    assert.equal(mark.unavailable, true);
    assert.deepEqual(mark.parts, []);
  }
  await assert.rejects(f.send(pending), /失效/);
  assert.equal(f.calls.length, 2);
});

test('101 · a private note quoted into a manuscript cannot escape through a later ordinary follow-up', async (t) => {
  const f = await setup(t);
  const w = f.writing.create({ title: '散步' });
  const id = await f.mark({
    kind: 'note',
    sourceId: 'notes/一.md',
    version: 'v1',
    parts: [part('保密的私人摘录')],
  });
  await f.send(await f.save(draft([id], { route: 'full', workId: w.id })));
  const follow = () =>
    f.writing.ask(
      {
        id: w.id,
        version: f.writing.get(w.id).version,
        partnerId: 'boyuan',
        action: 'discuss',
        question: '继续说',
      },
      () => {},
      new AbortController().signal,
    );
  await follow();
  assert.match(JSON.stringify(f.writes[1].history), /保密的私人摘录/);
  f.notes.clear();
  await follow();
  assert.deepEqual(f.writes[2].history, []);
  const state = await f.api.read();
  assert.deepEqual(state.marks[0].parts, []);
  assert.ok(state.threads[0].turns.slice(0, 2).every((t) => !t.reply));
});

test('101 · a second device editing a sending draft keeps a separate, unsent follow-up', async (t) => {
  const f = await setup(t);
  const id = await f.mark();
  const d = await f.save(draft([id]));
  const first = f.send(d);
  const copy = await f.save(
    draft([id], { id: d.id, revision: d.revision, device: 'iPad', question: '另一份问题' }),
  );
  const { sentId } = await first;
  const follow = (await f.api.read()).drafts[0];
  assert.equal(follow.id, copy.id);
  assert.notEqual(follow.id, d.id);
  assert.equal(follow.threadId, sentId);
  assert.equal(follow.question, '另一份问题');
  assert.equal(f.calls.length, 1);
});

test('101 · project note location comes from the opened snapshot and travels with the sent quotation', async (t) => {
  const f = await setup(t);
  const sourceId = '10-Projects/散文/门外.md';
  const sha = '6'.repeat(40);
  const version = 'f'.repeat(40);
  const body = '有人在**门外**等候。\n';
  f.notes.set(sourceId, { raw: '# 门外\n\n' + body, body, oid: version, sha });
  const mark = { kind: 'note', sourceId, version, parts: [part('在门外等候', 2)] };
  await assert.rejects(f.mark({ ...mark, commit: sha }));
  const id = await f.mark(mark);
  const sent = await f.send(await f.save(draft([id])));
  const ref = sent.threads[0].turns[0].refs[0];
  assert.equal(ref.commit, sha);
  assert.equal(ref.locator, 'L3-L3');
  assert.equal(ref.sourceId, sourceId);
  assert.doesNotMatch(JSON.stringify(f.calls), /10-Projects|66666666666666/);
});
