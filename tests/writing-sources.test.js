import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createWritingSources } from '../src/main/infrastructure/writing-sources.js';

const sha = 'a'.repeat(40);
const id = 'b'.repeat(64);
const job = 'c'.repeat(64);
const importedAt = '2026-12-15T01:02:03.000Z';

function note(path, revision = sha, locator = 'L3-L7') {
  const uri = path.split('/').map(encodeURIComponent).join('/');
  return {
    kind: 'project',
    title: '夏至',
    text: '和哥哥一起等信。',
    path,
    locator,
    url: 'https://github.com/LionelHao/dev-brain/blob/' + revision + '/' + uri + '#' + locator,
  };
}

function fixture(sources = []) {
  const state = {
    sources,
    items: [],
    hits: [],
    works: [],
    views: [],
    calls: [],
    denied: new Set(),
    status: {
      current: true,
      indexedSha: sha,
      mirrorSha: sha,
      preferences: { inbox: true, daily: true },
      indexedPreferences: { inbox: true, daily: true },
    },
  };
  const ports = {
    library: {
      async list() {
        state.calls.push('list');
        return { items: state.items };
      },
      async text(key) {
        state.calls.push(['text', key]);
        return { body: { text: '他等了一天。信箱里没有信。' } };
      },
    },
    portable: {
      allowsDocument(origin, document) {
        assert.equal(origin, '');
        return !state.denied.has(document);
      },
    },
    projects: {
      async vaultStatus() {
        state.calls.push('status');
        return state.status;
      },
      async search(...args) {
        state.calls.push(args);
        return { hits: state.hits };
      },
      recall() {
        assert.fail('禁止读取旧讨论');
      },
      refresh() {
        assert.fail('禁止刷新远端');
      },
    },
    shelf: {
      async search(query, params) {
        state.calls.push([query, params]);
        return state.hits;
      },
    },
    store: {
      list() {
        return { sources: state.sources };
      },
      publishedWorks() {
        state.calls.push('published');
        return state.works;
      },
      read() {
        assert.fail('禁止读取其他草稿');
      },
    },
    sync: {
      viewpoints() {
        state.calls.push('viewpoints');
        return state.views;
      },
    },
  };
  const controller = new AbortController();
  const api = createWritingSources(ports);
  const find = (source, query = '信箱') => api.retrieve(source, query, controller.signal);
  return { state, ports, controller, find, ...api };
}

test('065 AC-1 未开放写作时不触碰其他数据源，阅读许可和主动预填均不会开启查阅', async () => {
  const f = fixture();
  for (const source of ['daily', 'work', 'shelf', 'works', 'inbox', 'viewpoints', 'recall', 'webSearch']) {
    assert.deepEqual(await f.find(source), []);
  }
  assert.deepEqual(await f.current([{ source: 'daily' }, { source: 'shelf' }, { source: 'works' }]), [
    false,
    false,
    false,
  ]);
  assert.deepEqual(f.state.calls, []);
});

test('065 AC-1/2 书架白名单先于召回，结果再次核对可见性和导入版本，保留页码与字符范围', async () => {
  const f = fixture(['shelf']);
  const txt = 'd'.repeat(64);
  f.state.denied.add(job);
  f.state.items = [
    { id, title: '家书', kind: 'pdf', importedAt },
    { id: txt, title: '等信', kind: 'txt', importedAt },
    { id: job, title: '私密', kind: 'pdf', importedAt },
    { id: 'e'.repeat(64), title: '本机', kind: 'epub', importedAt },
  ];
  const entry = { kind: 'library', document: id, page: 9, text: '信箱' };
  f.state.hits = [
    entry,
    { ...entry, document: job },
    { ...entry, document: txt, page: null },
    { ...entry, kind: 'project' },
    { ...entry, document: '未登记' },
    { ...entry, document: txt, page: null, text: '无对应正文' },
  ];
  const found = await f.find('shelf');
  assert.deepEqual(f.state.calls[1][1].allowedDocuments, [id, txt, 'e'.repeat(64)]);
  assert.ok(
    f.state.calls
      .filter(Array.isArray)
      .slice(1)
      .every(([, key]) => key === txt),
  );
  assert.deepEqual(found, [
    { source: 'shelf', title: '家书', origin: id, text: '信箱', locator: '第 9 页', stamp: importedAt },
    { source: 'shelf', title: '等信', origin: txt, text: '信箱', locator: '第 7–8 字', stamp: importedAt },
  ]);
  assert.deepEqual(await f.current(found), [true, true]);
  f.state.denied.add(id);
  f.state.items[1].importedAt = '2026-12-16T01:02:03.000Z';
  assert.deepEqual(await f.current(found), [false, false]);
  f.state.items = [];
  assert.deepEqual(await f.current(found), [false, false]);
});

test('065 AC-1/2 工作、日记、收件箱和归档观点按单一范围查本机，固定提交与原始行号', async () => {
  const cases = {
    work: '30-Knowledge/信箱.md',
    daily: 'Daily/夏至.md',
    inbox: '00-Inbox/信箱.md',
    viewpoints: '20-Areas/观点/家书.md',
  };
  const f = fixture(Object.keys(cases));
  f.state.hits = Object.values(cases).map((path) => note(path));
  const excerpts = [];
  for (const [source, path] of Object.entries(cases)) {
    const [found, ...extra] = await f.find(source);
    assert.deepEqual(extra, []);
    assert.deepEqual(found, {
      source,
      title: '夏至',
      text: '和哥哥一起等信。',
      stamp: sha,
      origin: path,
      locator: 'L3-L7',
    });
    excerpts.push({ ...found, id: randomUUID(), approved: true });
    const args = f.state.calls.filter(Array.isArray).at(-1);
    assert.deepEqual(args.slice(0, 5), ['信箱', undefined, false, f.controller.signal, '']);
    assert.deepEqual(args[5], {
      current: false,
      shelf: false,
      work: false,
      daily: false,
      inbox: false,
      viewpoints: false,
      [source]: true,
    });
    assert.equal(args[6], false);
    assert.deepEqual(args[7], { allowStale: true });
  }
  f.state.calls = [];
  assert.deepEqual(await f.current(excerpts), [true, true, true, true]);
  assert.deepEqual(f.state.calls, ['status']);
  f.state.status.preferences.daily = false;
  f.state.status.indexedPreferences.inbox = false;
  f.state.sources = ['work', 'daily', 'inbox'];
  assert.deepEqual(await f.current(excerpts), [true, false, false, false]);
  f.state.status.indexedSha = f.state.status.mirrorSha = 'c'.repeat(40);
  assert.deepEqual(await f.current(excerpts), [false, false, false, false]);
});

test('065 AC-1 禁止旧讨论、作品、错分目录、非固定或伪造来源进入笔记', async () => {
  const f = fixture(['work']);
  const bad = [
    '20-Areas/阅读/书籍/书/讨论/第0001轮.md',
    '10-Projects/书/讨论/甲.md',
    '20-Areas/个人作品/甲/正文.md',
    '20-Areas/阅读/长期问题/甲.md',
    '20-Areas/阅读/思想回顾/甲.md',
    '20-Areas/阅读/书籍/书/资料.md',
    '10-Projects/甲/观点/观点.md',
    '10-Projects/甲/../乙.md',
    '30-Knowledge/../../Daily/秘密.md',
    'Daily/秘密.md',
    '00-Inbox/信.md',
    '未知/甲.md',
  ];
  const path = '10-Projects/家书/信箱.md';
  f.state.hits = [
    ...bad.map((p) => note(p)),
    note(path, 'c'.repeat(40)),
    note(path, 'main'),
    note(path, sha, 'L9-L1'),
    { ...note(path), url: note('Daily/信箱.md').url },
    { ...note(path), url: 'https://example.invalid' },
    {
      ...note(path),
      url: note(path).url.replace('github.com', 'github.com.invalid'),
    },
    { ...note(path), kind: 'web' },
    { ...note(path), locator: 'L1-L8' },
    note(path),
  ];
  assert.deepEqual(
    (await f.find('work')).map((hit) => hit.origin),
    [path],
  );
});

test('065 AC-1/2 索引状态不明、不匹配、撤权或取消时停止查阅', async () => {
  const f = fixture(['work', 'daily']);
  f.state.hits = [note('10-Projects/信/稿.md')];
  const base = f.state.status;
  for (const changes of [
    { current: false },
    { mirrorSha: '0'.repeat(40) },
    { error: '不可用' },
    { indexedSha: null },
  ]) {
    f.state.status = { ...base, ...changes };
    assert.deepEqual(await f.find('work'), []);
  }
  f.state.status = { ...base, preferences: {} };
  assert.deepEqual(await f.find('daily'), []);
  assert.equal(f.state.calls.some(Array.isArray), false);
  f.state.status = base;
  f.ports.projects.search = async () => {
    f.state.sources = [];
    return { hits: f.state.hits };
  };
  assert.deepEqual(await f.find('work'), []);
  f.state.sources = ['work'];
  f.ports.projects.search = async () => {
    f.state.status.current = false;
    return { hits: f.state.hits };
  };
  assert.deepEqual(await f.find('work'), []);
  f.state.status.current = true;
  f.ports.projects.search = async () => {
    f.controller.abort();
    return { hits: f.state.hits };
  };
  await assert.rejects(f.find('work'), { name: 'AbortError' });
  await assert.rejects(f.find('shelf'), { name: 'AbortError' });
});

test('065 AC-1/2 私人作品只查已有发布回执的固定版本，替代版本或撤权使旧摘录失效', async () => {
  const f = fixture(['works']);
  const work = {
    id: randomUUID(),
    version: 7,
    title: '旧信',
    body: '甲'.repeat(1400) + '信箱' + '乙'.repeat(1800),
  };
  f.state.works = [work, { ...work, id: randomUUID(), title: '另一稿', body: '无关' }];
  const [hit, ...extra] = await f.find('works', '铜牌 信箱');
  assert.equal(hit.origin, work.id);
  assert.equal(hit.title, work.title);
  assert.equal(hit.text.length, 1200);
  assert.match(hit.text, /信箱/);
  assert.deepEqual(extra, []);
  assert.deepEqual(f.state.calls, ['published']);
  assert.deepEqual(await f.current([hit]), [true]);
  work.version++;
  assert.deepEqual(await f.current([hit]), [false]);
  f.state.sources = [];
  assert.deepEqual(await f.find('works'), []);
  assert.deepEqual(await f.current([hit]), [false]);
});

test('065 AC-3 仅按作者指定的提炼任务预填本地观点，排除选文、旧讨论、无效或已消失的身份', () => {
  const f = fixture();
  f.state.views = [
    {
      id: job,
      title: '等信',
      markdown: '等信比等人更久。',
      anchor: { text: '划线' },
      sessionId: '原讨论',
      status: 'failed',
    },
    { id, title: '第二条', markdown: '另一个结论。' },
  ];
  assert.equal(f.viewpoint('原讨论'), undefined);
  assert.deepEqual(f.state.calls, []);
  assert.deepEqual(f.viewpoint(job), { title: '等信', text: '等信比等人更久。' });
  assert.deepEqual(f.state.sources, []);
  f.state.views.push({ ...f.state.views[0] });
  assert.equal(f.viewpoint(job), undefined);
  f.state.views = [];
  assert.equal(f.viewpoint(job), undefined);
});

test('065 AC-1 真实 TXT 书架索引可以在离线时查到合成段落，并能撤回', async (t) => {
  const { createLibrary } = await import('../src/main/library.js');
  const { createShelfSearch } = await import('../src/main/shelf-search.js');
  const { createPortableRag } = await import('../src/main/portable-rag.js');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'writing-sources-'));
  const library = createLibrary(join(root, 'library'));
  const shelf = createShelfSearch(join(root, 'shelf.sqlite3'), library);
  t.after(async () => {
    shelf.close();
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const name = join(root, '等信.txt');
  await writeFile(name, '一个夏天，海边的信箱里堆满了回信。');
  const { item } = await library.addFile(name);
  await shelf.refresh();
  await shelf.whenIdle();
  const ports = createWritingSources({
    library,
    shelf,
    portable: createPortableRag(library),
    store: { list: () => ({ sources: ['shelf'] }) },
  });
  const hits = await ports.retrieve('shelf', '信箱', new AbortController().signal);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].origin, item.id);
  assert.equal(hits[0].stamp, item.importedAt);
  assert.match(hits[0].text, /信箱/);
  assert.deepEqual(await ports.current(hits), [true]);
  await library.remove(item.id);
  assert.deepEqual(await ports.current(hits), [false]);
});
