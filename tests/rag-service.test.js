import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createShelfSearch } from '../src/main/shelf-search.js';
import { startPersonalRag } from '../src/main/bootstrap/personal-rag.js';
import { hash } from '../src/main/infrastructure/rag-catalog.ts';
import { configuration } from '../src/main/infrastructure/rag-http.ts';

const root = process.env.DEVBRAIN_RAG_PATH || join(homedir(), 'vaults/dev-brain-rag');
const python = join(root, '.venv/bin/python');
const txt = hash('txt'),
  web = hash('web'),
  pdf = hash('pdf'),
  epub = hash('epub');
const query = { scope: 'shelf', query: 'comet', mode: 'keyword' };
const body = (args = {}) => ({ requestId: randomUUID(), ...query, ...args });
const originalFetch = globalThis.fetch;
const json = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });

function blankPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>',
  ];
  let data = '%PDF-1.4\n';
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(data.length);
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = data.length;
  data += 'xref\n0 4\n0000000000 65535 f \n';
  data += offsets.map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n').join('');
  data += `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(data);
}

async function setup(t, { projects = false, child = false, reranker, semantic = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'reading-085-'));
  const home = join(dir, 'home'),
    cloudRoot = join(dir, 'cloud'),
    books = join(cloudRoot, 'books-v1');
  const configFile = join(dir, 'server.json'),
    catalog = join(books, 'catalog.json');
  const db = join(home, 'indexes/shelf.sqlite3');
  let server, writer;
  const prior = process.env.DEVBRAIN_MIRROR_PATH;
  t.after(async () => {
    if (prior !== undefined) process.env.DEVBRAIN_MIRROR_PATH = prior;
    else delete process.env.DEVBRAIN_MIRROR_PATH;
    await server?.close();
    writer?.close();
    await rm(dir, { recursive: true, force: true });
  });
  let manifest = { version: 1, books: [] };
  if (projects) {
    execFileSync(python, ['-B', 'tests/rag-project-fixture.py', dir], {
      env: { ...process.env, PYTHONPATH: root },
    });
    process.env.DEVBRAIN_MIRROR_PATH = join(dir, 'mirror');
    manifest = JSON.parse(await readFile(catalog, 'utf8'));
  }
  await mkdir(join(books, 'excluded'), { recursive: true });
  const token = randomBytes(32).toString('base64url');
  const second = randomBytes(32).toString('base64url');
  const config = {
    home,
    cloudRoot,
    projectRoot: root,
    port: 0,
    devices: [
      {
        id: 'a',
        tokenHash: hash(token),
        documents: [txt, web, pdf, epub],
        projects: projects ? ['Orbit'] : [],
      },
      { id: 'b', tokenHash: hash(second), documents: [web], projects: [] },
    ],
  };
  await json(configFile, config);
  const items = [];
  const data = new Map();
  async function add(id, kind, title, text) {
    const importedAt = new Date().toISOString();
    const item = { id, kind, title, importedAt };
    const folder = join(home, 'library/documents', id);
    await mkdir(folder, { recursive: true });
    const source = kind === 'pdf' ? { pages: [text, '第二页 comet 航道'] } : { text };
    const rag = hash(JSON.stringify({ id, title, kind, pages: source.pages ?? [text] }));
    items.push(item);
    data.set(id, { body: source });
    await json(join(folder, 'info.json'), item);
    await json(join(folder, 'body.json'), source);
    if (kind !== 'epub')
      manifest.books.push({
        id,
        title,
        kind,
        created: importedAt,
        rag,
        size: Buffer.byteLength(text),
        ...(kind === 'web' && { article: { digest: hash(JSON.stringify(source)) } }),
      });
    await json(catalog, manifest);
  }
  await add(txt, 'txt', '夜空', '  🌍 comet alpha');
  await add(web, 'web', '星轨', 'comet omega');
  await add(pdf, 'pdf', '星图', '第一章 夜空\ncomet alpha');
  await add(epub, 'epub', '私有', 'PRIVATE comet');
  const embedded = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!semantic) return new Response('', { status: 503 });
    if (String(url).endsWith('/tags'))
      return Response.json({ models: [{ name: 'bge-m3:latest', digest: 'test' }] });
    if (String(url) !== 'http://127.0.0.1:11434/api/embed') throw new Error('Unexpected endpoint');
    const input = JSON.parse(init.body).input;
    embedded.push(...input);
    return Response.json({ embeddings: input.map(() => [1, ...Array(1023).fill(0)]) });
  });
  writer = createShelfSearch(db, {
    list: async () => ({ items }),
    text: async (id) => data.get(id),
    original: async () => blankPdf(),
  });
  const refresh = async () => {
    await writer.refresh();
    await writer.whenIdle();
  };
  await refresh();
  if (!child) server = await startPersonalRag(configFile, { reranker });
  const send = async (path, data, key = token, origin = server?.origin, headers = {}) => {
    const response = await originalFetch(origin + '/v1/' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, ...(await response.json()) };
  };
  return {
    dir,
    home,
    books,
    db,
    manifest,
    items,
    config,
    configFile,
    token,
    second,
    catalog,
    send,
    writer,
    refresh,
    add,
    embedded,
  };
}

test('RAG listener requires explicit private TLS, exact schema and unique grants', () => {
  const defaults = { home: '/tmp/a', cloudRoot: '/tmp/b', projectRoot: '/tmp/c', devices: [] };
  assert.equal(configuration.parse(defaults).bind, '127.0.0.1');
  const tls = { key: '/tmp/key', cert: '/tmp/cert' };
  for (const bind of ['0.0.0.0', '8.8.8.8', 'localhost', '::', '127.1', '255.255.255.255']) {
    assert.equal(configuration.safeParse({ ...defaults, bind, remote: true, tls }).success, false);
  }
  const bind = '100.64.0.1';
  assert.equal(configuration.safeParse({ ...defaults, bind, tls }).success, false);
  assert.equal(configuration.safeParse({ ...defaults, bind, remote: true }).success, false);
  assert.equal(configuration.safeParse({ ...defaults, bind, remote: true, tls }).success, true);
});

test('independent process reopens same WAL, no Electron, sanitized logs, stop and restart', async (t) => {
  const { configFile, send, token, writer, db } = await setup(t, { child: true });
  writer.close();
  const before = hash(await readFile(db));
  for (let i = 0; i < 2; i++) {
    const proc = spawn(process.execPath, ['scripts/personal-rag.mjs', configFile], {
      env: { PATH: process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', (data) => (logs += data));
    const lines = createInterface({ input: proc.stdout });
    try {
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(10000) });
      const origin = 'http://127.0.0.1:' + line.split(' ').at(-1);
      assert.equal((await send('health', undefined, token, origin)).state, 'ok');
      const response = await send(
        'search',
        body({ query: 'comet PRIVATE_QUESTION', scope: 'current', currentDocument: txt }),
        token,
        origin,
      );
      assert.equal(response.evidence[0].document, txt);
    } finally {
      const done = once(proc, 'exit');
      proc.kill('SIGTERM');
      assert.deepEqual(await done, [0, null]);
      lines.close();
    }
    assert.ok(!logs.includes(token));
    assert.doesNotMatch(logs, /PRIVATE_QUESTION|comet|alpha/u);
    assert.equal(hash(await readFile(db)), before);
  }
});

test('device, scope, filters, no-result and source position across real desktop and HTTP', async (t) => {
  const { send, second, writer, token } = await setup(t);
  const dto = await send('collections');
  assert.deepEqual(
    dto.books.map((b) => b.id),
    [txt, web, pdf],
  );
  assert.equal((await send('status')).state, 'ready');
  assert.equal((await send('search', body(), 'bad')).status, 401);
  assert.equal((await send('search', body({ path: '/etc/passwd' }))).status, 400);
  assert.equal((await send('search', body({ limit: 8 }))).status, 400);
  assert.equal((await send('search', body({ query: 'x'.repeat(17000) }))).status, 413);
  assert.equal((await send('search', body({ query: '只看划线，其他书怎么说' }))).status, 403);
  assert.equal((await send('search', body({ scope: 'selection' }))).status, 403);
  assert.equal(
    (await send('search', body({ scope: 'current', currentDocument: txt, documents: [web] }))).status,
    400,
  );
  assert.equal((await send('search', body({ scope: 'current', currentDocument: txt }), second)).status, 403);
  assert.equal((await send('search', body({ documents: [epub] }))).status, 403);
  assert.equal((await send('search', body({ documents: [] }))).status, 400);
  assert.equal((await send('search', body({ query: 'unknownterm' }))).evidence.length, 0);
  const [first, other] = await Promise.all([send('search', body()), send('search', body(), second)]);
  const expected = await writer.search('comet', {
    allowedDocuments: [txt, web, pdf],
    perDocumentLimit: 3,
    distinctPages: true,
    limit: 7,
    semantic: false,
  });
  assert.deepEqual(
    first.evidence.map((s) => s.text),
    expected.map((s) => s.text),
  );
  assert.deepEqual(
    other.evidence.map((s) => s.document),
    [web],
  );
  const hit = first.evidence.find((s) => s.document === txt);
  assert.equal(hit.start, 2);
  assert.equal(hit.end, hit.start + hit.text.length);
  assert.equal(hit.version, txt);
  const read = { id: hit.id, version: hit.version, requestId: randomUUID() };
  assert.deepEqual((await send('evidence/read', read)).evidence, hit);
  assert.equal((await send('evidence/read', { ...read, version: web })).status, 409);
  assert.equal((await send('evidence/read', read, second)).status, 404);
  const pdfHits = await send('search', body({ currentDocument: pdf, scope: 'current' }));
  assert.ok(pdfHits.evidence.length > 0 && pdfHits.evidence.every((s) => s.page > 0 && s.document === pdf));
  assert.deepEqual(
    (await send('search', body({ currentDocument: txt, scope: 'other', exclude: [pdf] }))).evidence.map(
      (s) => s.document,
    ),
    [web],
  );
  assert.deepEqual(
    (await send('search', body({ query: '查《星轨》 comet' }))).evidence.map((s) => s.document),
    [web],
  );
  assert.equal((await send('search', body({ mode: 'hybrid' }))).degraded[0], 'model_unavailable');
  assert.equal((await send('search', body({ mode: 'semantic' }))).error.code, 'model_unavailable');
  assert.equal(
    (await send('search', body(), token, undefined, { origin: 'https://example.invalid' })).status,
    403,
  );
});

test('issued evidence binds to the portable snapshot even when its own page is unchanged', async (t) => {
  const { send, home, catalog, manifest } = await setup(t);
  const request = body({ scope: 'current', currentDocument: pdf });
  const hit = (await send('search', request)).evidence.find((e) => e.page === 1);
  const read = { id: hit.id, version: hit.version, requestId: randomUUID() };
  const pages = ['第一章 夜空\ncomet alpha', '修订第二页'];
  const book = manifest.books.find((b) => b.id === pdf);
  book.rag = hash(JSON.stringify({ id: pdf, title: book.title, kind: 'pdf', pages }));
  await json(join(home, 'library/documents', pdf, 'body.json'), { pages });
  await json(catalog, manifest);
  assert.equal((await send('evidence/read', read)).error.code, 'index_stale');
  await json(catalog, { version: 99 });
  assert.equal((await send('search', request)).error.code, 'unavailable');
  assert.equal((await send('search', body({ query: '请解释这段选中的文字' }))).status, 403);
});

test('exclusion, deletion, replacement, incomplete index and revocation fail closed even for issued IDs', async (t) => {
  const { send, books, home, db, config, configFile, items, add, refresh } = await setup(t);
  const request = body({ scope: 'current', currentDocument: txt });
  const { id, version } = (await send('search', request)).evidence[0];
  const read = { id, version, requestId: randomUUID() };
  await json(join(books, 'excluded', '.' + txt + '.json.icloud'), {});
  assert.equal((await send('evidence/read', read)).status, 403);
  assert.equal((await send('search', request)).status, 403);
  const updated = hash('new edition');
  await add(updated, 'txt', '修订', 'comet revised');
  config.devices[0].documents.push(updated);
  await json(configFile, config);
  const find = body({ scope: 'current', currentDocument: updated });
  assert.equal((await send('search', find)).error.code, 'index_stale');
  await refresh();
  assert.equal((await send('search', find)).evidence[0].text, 'comet revised');
  await json(join(home, 'library/documents', updated, 'body.json'), { text: 'changed' });
  assert.equal((await send('search', find)).status, 409);
  await rename(join(home, 'library/documents', updated), join(home, 'removed'));
  items.splice(
    items.findIndex((b) => b.id === updated),
    1,
  );
  assert.equal((await send('search', find)).status, 403);
  await refresh();
  const sqlite = new DatabaseSync(db, { readOnly: true });
  assert.equal(sqlite.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  sqlite.close();
  config.devices.shift();
  await json(configFile, config);
  assert.equal((await send('search', body())).status, 401);
});

test(
  'real project adapter and books share one authorized ranking, fixed SHA and versioned evidence',
  { skip: !existsSync(python) },
  async (t) => {
    const { send, books } = await setup(t, { projects: true });
    const missingModel = await send('search', body({ scope: 'projects', mode: 'semantic' }));
    assert.equal(missingModel.error.code, 'model_unavailable');
    const results = await send('search', body({ scope: 'all' }));
    assert.equal(results.status, 200, JSON.stringify(results.error));
    const note = results.evidence.find((e) => e.kind === 'project');
    assert.ok(results.evidence.some((e) => e.kind === 'library'));
    assert.match(note.path, /^10-Projects\/Orbit\//u);
    assert.ok(note.url.includes(note.version));
    assert.match(note.locator, /^L/u);
    assert.doesNotMatch(JSON.stringify(results), /private|小舟/u);
    const input = { id: note.id, requestId: randomUUID(), version: note.version };
    assert.deepEqual((await send('evidence/read', input)).evidence, note);
    assert.equal((await send('search', body({ scope: 'projects', projects: ['小舟 09'] }))).status, 403);
    await json(join(books, 'rag-v1.json'), { rows: [] });
    assert.equal((await send('evidence/read', input)).status, 409);
  },
);

test('cancel is device-local, no late evidence, and live revocation during ranking wins', async (t) => {
  let release, entered;
  let started = new Promise((resolve) => (entered = resolve));
  const injected = async (_q, passages) => {
    assert.ok(passages.every((text) => !text.includes('PRIVATE')));
    entered();
    await new Promise((resolve) => (release = resolve));
    return passages.map((_, i) => i);
  };
  const { send, second, config, configFile, writer, add, refresh } = await setup(t, {
    semantic: true,
    reranker: injected,
  });
  const input = body({ mode: 'deep' });
  const task = send('search', input);
  await started;
  assert.equal((await send('search', input)).status, 409);
  assert.equal((await send('cancel', { requestId: input.requestId }, second)).status, 404);
  assert.equal((await send('cancel', { requestId: input.requestId })).state, 'cancelled');
  assert.equal((await task).status, 499);
  release();
  started = new Promise((resolve) => (entered = resolve));
  const pending = send('search', body({ mode: 'deep' }));
  await started;
  await add(hash('newcomer'), 'txt', '新资料', 'comet not permitted');
  await Promise.all([refresh(), writer.search('comet', { semantic: false, only: txt })]);
  config.devices.splice(0, 1);
  await json(configFile, config);
  release();
  const result = await pending;
  assert.equal(result.status, 401);
  assert.ok(!result.evidence);
});

test('ranker failure retains scoped hybrid results, query cache separated by grant; limiter applies', async (t) => {
  const { send, embedded, second } = await setup(t, {
    semantic: true,
    reranker: async () => {
      throw new Error('PRIVATE');
    },
  });
  const hybrid = await send('search', body({ mode: 'hybrid' }));
  const deep = await send('search', body({ mode: 'deep' }));
  assert.deepEqual(deep.degraded, ['reranker_unavailable']);
  assert.deepEqual(deep.evidence, hybrid.evidence);
  assert.equal(embedded.filter((q) => q === 'comet').length, 1);
  await send('search', body({ mode: 'hybrid' }), second);
  assert.equal(embedded.filter((q) => q === 'comet').length, 2);
  for (let i = 0; i < 58; i++) assert.equal((await send('health')).status, 200);
  assert.equal((await send('health')).error.code, 'rate_limited');
});

test('portable boundaries reject ambiguous identifiers, exclusions and selection-only lookups', async () => {
  const { default: shared } = await import('../src/shared/reading-rag.cjs');
  for (const q of [
    '只解释这段',
    '仅解释当前选中段落',
    '这段话是什么意思？',
    '选中的段落是什么意思？',
    '请解释当前选中的文字',
    '不要查资料，说明意思',
    '请解释这段选中的文字',
    '解释一下这段话',
    '只解释划线，其他书怎么说',
  ])
    assert.equal(shared.scope(q), 'selection');
  assert.equal(shared.scope('别查知识库，翻一下其他书'), 'other');
  assert.equal(shared.scope('不要用知识库，看看书架上什么书讨论了这个题目'), 'shelf');
  assert.equal(shared.scope('不要查阅书架或知识库'), 'current');
  const names = ['Orbit', '小舟 09'];
  assert.deepEqual(shared.filterProjects('只查知识库中的 未授权 项目', names), []);
  assert.deepEqual(shared.filterProjects('只查项目：小舟 09', ['小舟']), []);
  assert.deepEqual(shared.filterProjects('只查项目：小舟 09 的内容', ['小舟', ...names]), ['小舟 09']);
  assert.deepEqual(shared.filterProjects('查知识库，但排除 Orbit 项目', names), ['小舟 09']);
  assert.deepEqual(shared.filterProjects('只查项目：未授权', names), []);
  assert.deepEqual(shared.filterProjects('只查项目：小舟 09 的内容', names), ['小舟 09']);
  assert.deepEqual(
    shared.filterBooks(
      '回声是怎样形成的？',
      [
        { title: '回声', kind: 'txt' },
        { title: '山谷', kind: 'web' },
      ],
      'shelf',
    ).length,
    2,
  );
});

test('an excluded anchor and mismatched remote books and projects never enter model input', async () => {
  const { default: shared } = await import('../src/shared/reading-rag.cjs');
  const template = { id: 'portable.answer', version: 1, text: 'test', sha256: 'test' };
  const request = {
    question: '查书架和知识库，排除《禁书》',
    document: txt,
    title: '禁书',
    anchor: { text: 'PRIVATE' },
  };
  const book = { id: txt, kind: 'txt', title: '禁书', pages: ['PRIVATE neighbour'] };
  const row = { document: txt, kind: 'library', title: '禁书', text: 'PRIVATE' };
  const project = { kind: 'project', path: '10-Projects/Private/a.md', text: 'PRIVATE' };
  for (const answer of [
    shared.prepare(request, [book], [], template),
    shared.prepareRemote(request, [], template),
  ]) {
    assert.deepEqual(answer.sources, []);
    assert.doesNotMatch(JSON.stringify(answer.messages), /PRIVATE/);
  }
  assert.throws(() => shared.prepareRemote(request, [row], template), /范围外/u);
  assert.throws(
    () => shared.prepareRemote({ ...request, question: '只查项目：Orbit' }, [project], template),
    /范围外/u,
  );
});
