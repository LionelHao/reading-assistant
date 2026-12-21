// TMPDIR=<isolated directory> node scripts/benchmark-rag-load.mjs
// The client, desktop indexer and service run in separate Node processes.
import './offline-env.js';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startPersonalRag } from '../src/main/bootstrap/personal-rag.js';
import { hash } from '../src/main/infrastructure/rag-catalog.ts';
import { createShelfSearch } from '../src/main/shelf-search.js';

const rounds = 20;
const modes = ['keyword', 'hybrid'];
const now = () => Number(process.hrtime.bigint()) / 1e6;
const round = (n) => Math.round(n * 100) / 100;
const probe = (i) => 'probe' + String(i).padStart(3, '0');
const path = (home) => join(home, 'indexes/shelf.sqlite3');
const read = async (filename) => JSON.parse(await readFile(filename, 'utf8'));
const write = (filename, value) => writeFile(filename, JSON.stringify(value), { mode: 0o600, flag: 'wx' });

async function fixtures(home) {
  const root = join(home, 'books-v1');
  await mkdir(join(root, 'excluded'), { recursive: true });
  const books = [];
  for (let index = 0; index < 18; index++) {
    // Each grant has its own top-ranked book, plus 16 common books.
    const text = Array.from({ length: 128 }, (_, i) => {
      const marker = (probe(i % 48) + ' ').repeat(index < 2 ? 8 : 1);
      return (marker + 'record ' + index + ' item ' + i + ' ' + 'sample passage '.repeat(40)).slice(0, 550);
    }).join('');
    const id = hash('txt\0' + text);
    const title = '合成书卷' + index;
    const kind = 'txt';
    const created = '2026-12-20T00:00:00.000Z';
    const dir = join(home, 'library/documents', id);
    await mkdir(dir, { recursive: true });
    await write(join(dir, 'info.json'), { id, title, kind, importedAt: created });
    await write(join(dir, 'body.json'), { text });
    const packed = { id, title, kind, pages: [text] };
    await mkdir(join(root, id));
    await write(join(root, id, 'rag-v1.json'), packed);
    books.push({
      id,
      title,
      kind,
      created,
      size: Buffer.byteLength(text),
      rag: hash(JSON.stringify(packed)),
    });
  }
  await write(join(root, 'catalog.json'), { version: 1, books });
  const tokens = modes.map(() => randomBytes(32).toString('base64url'));
  const devices = modes.map((id, i) => ({
    id,
    tokenHash: hash(tokens[i]),
    documents: [books[i].id, ...books.slice(2).map((b) => b.id)],
    projects: [],
  }));
  await write(join(home, 'server.json'), { home, cloudRoot: home, projectRoot: home, devices, port: 0 });
  return { devices, tokens };
}

function checkIndex(home, expected) {
  const db = new DatabaseSync(path(home), { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    const row = db.prepare('SELECT count(*) AS n, count(vector) AS vectors FROM snippets').get();
    assert.equal(row.n, expected);
    assert.equal(row.vectors, expected);
    assert.deepEqual(
      db
        .prepare('PRAGMA integrity_check')
        .all()
        .map((x) => x.integrity_check),
      ['ok'],
    );
    return row.n;
  } finally {
    db.close();
  }
}

async function desktop(home) {
  const { books } = await read(join(home, 'books-v1/catalog.json'));
  const { devices } = await read(join(home, 'server.json'));
  const text = async (id) => ({ body: await read(join(home, 'library/documents', id, 'body.json')) });
  const shelf = createShelfSearch(path(home), {
    list: async () => ({ items: books }),
    text,
  });
  async function refresh() {
    await shelf.refresh();
    await shelf.whenIdle();
    assert.equal(shelf.status().indexed, 18 * 128 + (books.length - 18) * 24);
  }
  await refresh();
  return {
    initial: checkIndex(home, 18 * 128),
    close: shelf.close,
    async run({ query, update }) {
      // Background imports are real desktop-only documents, absent from both
      // grants. A different grant mutation would invalidate evidence comparison.
      if (update) {
        const text = ('unshared ' + query + ' ').repeat(800).slice(0, 550 * 24);
        const id = hash('txt\0' + text);
        const dir = join(home, 'library/documents', id);
        await mkdir(dir);
        await write(join(dir, 'body.json'), { text });
        books.push({ id, title: 'private', kind: 'txt' });
      }
      const start = now();
      const indexing = update ? refresh().then(now) : null;
      const bodyRead = text(books[0].id).then(({ body }) => {
        const ms = now() - start;
        assert(body.text.includes(query));
        return ms;
      });
      const reads = [];
      for (const { id: mode, documents } of devices) {
        const begin = now();
        const hits = await shelf.search(query, {
          mode,
          allowedDocuments: documents,
          limit: 7,
          perDocumentLimit: 3,
          distinctPages: true,
        });
        reads.push({ ms: now() - begin, hits });
      }
      return { reads, start, end: await indexing, bodyMs: await bodyRead };
    },
  };
}

// Stub every fetch in both application processes. The client process only
// connects to the ephemeral loopback port returned by startPersonalRag.
async function child(role, home) {
  globalThis.fetch = async (url, init) => {
    if (url === 'http://127.0.0.1:11434/api/tags')
      return Response.json({ models: [{ name: 'bge-m3:latest', digest: 'synthetic-v1' }] });
    assert.equal(url, 'http://127.0.0.1:11434/api/embed');
    const embeddings = JSON.parse(init.body).input.map((text) => {
      const vector = Array(1024).fill(0);
      vector[Number(/probe(\d+)/u.exec(text)[1])] = 1;
      return vector;
    });
    return Response.json({ embeddings });
  };
  const app = role === 'desktop' ? await desktop(home) : await startPersonalRag(join(home, 'server.json'));
  let cpu = process.cpuUsage();
  process.on('message', async (msg) => {
    if (msg === 'close') {
      await app.close();
      process.disconnect();
    } else if (msg === 'resources') {
      const { user, system } = process.cpuUsage(cpu);
      cpu = process.cpuUsage();
      process.send({
        cpuMs: round((user + system) / 1000),
        rssMiB: round(process.memoryUsage().rss / 2 ** 20),
        processPeakMiB: round(process.resourceUsage().maxRSS / 1024),
      });
    } else process.send(await app.run(msg));
  });
  process.send(app.origin ?? app.initial);
}

function spawn(role, home) {
  const worker = fork(new URL(import.meta.url), [role, home], { env: { HOME: home, TMPDIR: home } });
  const exit = once(worker, 'exit');
  function next() {
    return new Promise((resolve, reject) => {
      const died = () => reject(new Error(role + ' exited before replying'));
      worker.once('exit', died);
      worker.once('message', (value) => {
        worker.off('exit', died);
        resolve(value);
      });
    });
  }
  return {
    ready: next(),
    ask(msg) {
      const result = next();
      worker.send(msg);
      return result;
    },
    async close() {
      if (worker.connected) worker.send('close');
      await exit;
    },
  };
}

function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const q = (p) => round(sorted[Math.ceil(p * sorted.length) - 1]);
  return { n: sorted.length, p50: q(0.5), p95: q(0.95) };
}

async function measure(home, { tokens, devices }, writer, service) {
  const [initial, origin] = await Promise.all([writer.ready, service.ready]);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
  async function request(i, query, documents) {
    const requestId = randomUUID();
    const start = now();
    const res = await fetch(origin + '/v1/search', {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + tokens[i], 'content-type': 'application/json' },
      body: JSON.stringify({ requestId, scope: 'shelf', query, documents, mode: modes[i], limit: 7 }),
    });
    const body = await res.json();
    const end = now();
    if (documents) {
      assert.equal(res.status, 403);
      assert.equal(body.error.code, 'forbidden');
      return;
    }
    assert.equal(res.status, 200, JSON.stringify(body.error));
    assert.equal(body.requestId, requestId);
    assert.deepEqual(body.degraded, []);
    assert.equal(body.evidence.length, 7);
    assert.equal(body.evidence[0].document, devices[i].documents[0]);
    for (const hit of body.evidence) {
      assert(devices[i].documents.includes(hit.document));
      assert.equal(hit.method, modes[i]);
      assert.equal(hit.version, hit.document);
      assert.equal(hit.end - hit.start, hit.text.length);
    }
    return { start, end, hits: body.evidence, serviceMs: body.elapsedMs };
  }
  const roundsOf = (query) => modes.map((_, i) => request(i, query));
  const totals = () => Promise.all([writer.ask('resources'), service.ask('resources')]);
  async function phase(update) {
    const samples = modes.map(() => ({ desktop: [], http: [], service: [] }));
    const writes = [];
    const bodyReads = [];
    let overlapped = 0;
    await totals();
    const start = now();
    for (let i = 0; i < rounds; i++) {
      const query = probe(i);
      const [local, ...responses] = await Promise.all([writer.ask({ query, update }), ...roundsOf(query)]);
      bodyReads.push(local.bodyMs);
      assert(responses[0].end > responses[1].start && responses[1].end > responses[0].start);
      if (update) {
        writes.push(local.end - local.start);
        if (responses.every((r) => r.start < local.end && r.end > local.start)) overlapped++;
      }
      const evidence = ({ document, title, page, text }) => [document, title, page, text];
      responses.forEach((r, j) => {
        assert.deepEqual(r.hits.map(evidence), local.reads[j].hits.map(evidence));
        samples[j].desktop.push(local.reads[j].ms);
        samples[j].http.push(r.end - r.start);
        samples[j].service.push(r.serviceMs);
      });
    }
    const elapsedMs = round(now() - start);
    const [desktopProcess, serviceProcess] = await totals();
    return {
      elapsedMs,
      desktopProcess,
      serviceProcess,
      desktopBodyReadMs: distribution(bodyReads),
      ...(update && {
        incrementalRefreshMs: distribution(writes),
        bothRequestsOverlappedRefresh: overlapped,
      }),
      ...Object.fromEntries(
        samples.map((s, i) => [
          modes[i],
          {
            desktopMs: distribution(s.desktop),
            httpMs: distribution(s.http),
            serviceMs: distribution(s.service),
          },
        ]),
      ),
      matchingOrderedHits: rounds * modes.length * 7,
    };
  }
  const firstPair = await Promise.all(roundsOf(probe(45)));
  const steady = await phase(false);
  const updating = await phase(true);
  for (let i = 0; i < 2; i++) await request(i, probe(1), [devices[1 - i].documents[0]]);
  const final = checkIndex(home, initial + rounds * 24);
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    setup:
      'Two loopback clients, separate service and desktop Node processes, synthetic TXT, mocked 1024-D vectors, no model calls',
    timing:
      'Nearest rank. Desktop reads body.json while searching keyword then hybrid. Refresh through whenIdle. CPU per phase, RSS at phase end, peak since process start.',
    journalMode: 'wal',
    integrityCheck: 'ok',
    initial,
    final,
    snippetsPerGrant: 17 * 128,
    crossGrantRequestsForbidden: 2,
    firstHttpMs: Object.fromEntries(firstPair.map((r, i) => [modes[i], round(r.end - r.start)])),
    steady,
    updating,
  };
}

if (process.send) await child(...process.argv.slice(2));
else {
  const home = await mkdtemp(join(tmpdir(), 'rag-wal-load-'));
  const workers = [];
  try {
    const data = await fixtures(home);
    for (const role of ['desktop', 'service']) workers.push(spawn(role, home));
    console.log(JSON.stringify(await measure(home, data, ...workers), null, 2));
  } finally {
    await Promise.all(workers.map((worker) => worker.close()));
    await rm(home, { recursive: true });
  }
}
