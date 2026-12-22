import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { noteBrowser } from '../src/main/application/note-browser.ts';
import { createRagProjects } from '../src/main/infrastructure/rag-projects.ts';
import { createProjectSearch } from '../src/main/project-search.js';
import { createPortableRag } from '../src/main/portable-rag.js';
import { createCloudShelf } from '../src/main/icloud-shelf.js';

const root = process.env.DEVBRAIN_RAG_PATH || join(homedir(), 'vaults/dev-brain-rag');
const python = join(root, '.venv/bin/python');
const skip = existsSync(python) ? false : 'requires the dev-brain-rag virtual environment';
const signal = new AbortController().signal;

test('099 目录、文档和原文通过真实只读索引衔接，不读取同目录其他文档', { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'reading-note-directory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync(python, ['-B', 'tests/rag-project-fixture.py', dir], {
    env: { PATH: '/usr/bin:/bin', PYTHONPATH: root },
  });
  const database = join(dir, 'home/indexes/dev-brain.sqlite3');
  const previous = process.env;
  process.env = { ...previous, DEVBRAIN_MIRROR_PATH: join(dir, 'mirror') };
  const projects = createProjectSearch(database);
  process.env = previous;
  t.after(projects.close);
  const source = { current: false, shelf: false, work: true, viewpoints: false, daily: false, inbox: false };
  const seen = new Set();
  const browser = noteBrowser(projects.browseNotes, source, signal, (scope) => seen.add(scope));
  const before = await readFile(database);
  const result = await browser.list(undefined, '项目 · Orbit');
  const directory = result.folders.find((f) => f.name === '项目 · Orbit');
  assert.equal(directory.count, 2);
  assert.doesNotMatch(JSON.stringify(result), /10-Projects|thread.md|讨论/u);
  const page = await browser.list(directory.ref);
  assert.equal(page.documents.length, 2);
  const note = page.documents.find((d) => d.title === 'Nearby');
  assert.ok(note);
  const { hits } = await browser.read(note.ref, 'semantic');
  assert.deepEqual(
    hits.map((h) => h.path),
    ['10-Projects/Orbit/near.md'],
  );
  assert.equal(hits[0].locator, 'L1-L2');
  assert.match(hits[0].url, /\/blob\/[a-f0-9]{40}\/10-Projects\/Orbit\/near\.md#L1-L2$/u);
  assert.match(hits[0].text, /semantic neighbor/u);
  assert.deepEqual([...seen], ['work']);
  assert.deepEqual(await readFile(database), before);
  await writeFile(join(dir, 'home/indexes/dev-brain.error'), 'source');
  await assert.rejects(browser.read(note.ref, 'semantic'), /无法核实知识库/u);
  assert.equal(projects.forWriting.browseNotes, undefined);
});

test(
  'iCloud omits stale releases even on a cache hit and retains the last project file',
  { skip },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'reading-rag-project-sync-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const mirror = join(dir, 'mirror');
    const database = join(dir, 'home/indexes/dev-brain.sqlite3');
    const cloud = join(dir, 'cloud');
    const bytes = () => readFile(join(cloud, 'books-v1/rag-v1.json'));
    const catalog = async () => JSON.parse(await readFile(join(cloud, 'books-v1/catalog.json')));
    execFileSync(python, ['-B', 'tests/rag-project-fixture.py', dir], {
      env: { PATH: '/usr/bin:/bin', PYTHONPATH: root },
    });
    const previous = process.env.DEVBRAIN_MIRROR_PATH;
    process.env.DEVBRAIN_MIRROR_PATH = mirror;
    const projects = createProjectSearch(database);
    if (previous === undefined) delete process.env.DEVBRAIN_MIRROR_PATH;
    else process.env.DEVBRAIN_MIRROR_PATH = previous;
    t.after(() => projects.close());
    const library = { list: async () => ({ items: [] }) };
    const portable = createPortableRag(library, projects);
    const shelf = createCloudShelf(cloud, library, { all: async () => [] }, undefined, portable);
    const initial = await bytes();
    const digest = (await catalog()).projects;
    assert.ok(digest);
    await shelf.refresh();
    assert.equal((await catalog()).projects, digest);
    const cached = await portable.projectData();
    assert.equal(cached, await portable.projectData());

    const error = join(dir, 'home/indexes/dev-brain.error');
    await writeFile(error, 'source');
    await shelf.refresh();
    assert.equal((await catalog()).projects, undefined);
    assert.deepEqual(await bytes(), initial);
    await rename(error, error + '.resolved');
    await shelf.refresh();
    assert.equal((await catalog()).projects, digest);
    assert.notEqual(await portable.projectData(), cached);

    await rename(database, database + '.away');
    await shelf.refresh();
    assert.equal((await catalog()).projects, undefined);
    assert.equal(await portable.projectData(), null);
    await rename(database + '.away', database);
    await shelf.refresh();
    assert.equal((await catalog()).projects, digest);

    await rename(join(mirror, '10-Projects/Orbit/near.md'), join(dir, 'removed.md'));
    execFileSync('git', ['-C', mirror, 'commit', '-qam', 'remove a private fixture note'], {
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    const { message } = await shelf.refresh();
    assert.match(message, /待重试/u);
    assert.equal((await catalog()).projects, undefined);
    assert.deepEqual(await bytes(), initial);
    await assert.rejects(portable.projectData(), /范围或版本已变化/u);
  },
);

test('project adapter rejects invalid scope, unavailable workers and cancellation safely', async () => {
  const adapter = createRagProjects('/missing/private.db', '/missing');
  await assert.rejects(adapter.search(['../Daily'], 'sensitive', 'keyword', signal), /^Error: unavailable$/);
  await assert.rejects(adapter.search([], 'sensitive', 'keyword', signal), /^Error: unavailable$/);
  await assert.rejects(adapter.search(['Orbit'], 'sensitive', 'keyword', signal), /^Error: unavailable$/);
  await assert.rejects(adapter.inspect(['Orbit'], AbortSignal.abort()), { name: 'AbortError' });
});

test(
  'real read-only project process isolates clients, checks Git and filters private iCloud rows',
  { skip },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'reading-rag-project-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const database = join(dir, 'home/indexes/dev-brain.sqlite3');
    const mirror = join(dir, 'mirror');
    execFileSync(python, ['-B', 'tests/rag-project-fixture.py', dir], {
      env: { PATH: '/usr/bin:/bin', PYTHONPATH: root },
    });
    const previous = process.env.DEVBRAIN_MIRROR_PATH;
    process.env.DEVBRAIN_MIRROR_PATH = mirror;
    const adapter = createRagProjects(database, root);
    if (previous === undefined) delete process.env.DEVBRAIN_MIRROR_PATH;
    else process.env.DEVBRAIN_MIRROR_PATH = previous;
    const before = await readFile(database);
    const exported = JSON.parse(await readFile(join(dir, 'cloud/books-v1/rag-v1.json'), 'utf8'));
    assert.equal(exported.rows.length, 3);
    assert.doesNotMatch(JSON.stringify(exported), /private/u);
    const snapshot = await adapter.inspect(['Orbit', 'missing', '个人作品'], signal);
    assert.deepEqual(snapshot.projects, ['Orbit']);
    assert.equal(snapshot.revision, exported.revision);
    const [orbit, boat] = await Promise.all([
      adapter.search(['Orbit'], 'comet', 'keyword', signal),
      adapter.search(['小舟 09'], 'comet', 'hybrid', signal),
    ]);
    assert.deepEqual(orbit.projects, ['Orbit']);
    assert.deepEqual(orbit.degraded, []);
    assert.deepEqual(boat.degraded, ['model_unavailable']);
    for (const [answer, path] of [
      [orbit, '10-Projects/Orbit/Orbit.md'],
      [boat, '10-Projects/小舟 09/小舟 09.md'],
    ]) {
      assert.equal(answer.revision, snapshot.revision);
      assert.equal(answer.updatedAt, snapshot.updatedAt);
      assert.equal(answer.hits.length, 1);
      assert.equal(answer.hits[0].path, path);
      assert.equal(answer.hits[0].locator, 'L1-L2');
      assert.equal(answer.hits[0].url, exported.rows.find((row) => row.path === path).url);
    }
    const missing = await adapter.search(['Orbit'], 'unrelated', 'keyword', signal);
    assert.deepEqual(missing.hits, []);
    await assert.rejects(adapter.search(['Orbit', 'missing'], 'comet', 'keyword', signal), /index_stale/u);
    await assert.rejects(adapter.search(['个人作品'], 'comet', 'keyword', signal), /index_stale/u);
    assert.deepEqual(await readFile(database), before);
    await writeFile(join(mirror, '10-Projects/Orbit/Orbit.md'), 'replacement');
    execFileSync('git', ['-C', mirror, 'commit', '-qam', 'new revision'], {
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    await assert.rejects(adapter.inspect(['Orbit'], signal), /index_stale/u);
    await assert.rejects(adapter.search(['Orbit'], 'comet', 'keyword', signal), /index_stale/u);
  },
);
