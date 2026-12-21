// Exercise the actual Node listener and Swift URLSession inside check.sh's
// disposable desktop and phone shelves. No desktop process or model is needed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startPersonalRag } from '../../src/main/bootstrap/personal-rag.js';
import { hash } from '../../src/main/infrastructure/rag-catalog.ts';
import { createLibrary } from '../../src/main/library.js';
import { createShelfSearch } from '../../src/main/shelf-search.js';

const home = process.argv[2];
const cloudRoot = join(home, 'cloud');
const manifest = JSON.parse(await readFile(join(cloudRoot, 'books-v1/catalog.json'), 'utf8'));
const documents = manifest.books.map(({ id }) => id);
assert.equal(documents.length, 3);
const token = randomBytes(32).toString('base64url');
const file = join(home, 'server.json');
const devices = [{ id: 'fixture-phone', tokenHash: hash(token), documents, projects: [] }];
await writeFile(file, JSON.stringify({ home, cloudRoot, projectRoot: home, port: 0, devices }), {
  mode: 0o600,
  flag: 'wx',
});

// Prohibit fetch even during index creation. Only the Swift child uses the
// network, restricted in code to the ephemeral port on 127.0.0.1 below.
const calls = [];
globalThis.fetch = async (url) => {
  calls.push(String(url));
  return new Response('', { status: 503 });
};
const writer = createShelfSearch(join(home, 'indexes/shelf.sqlite3'), createLibrary(join(home, 'library')));
try {
  await writer.refresh();
  await writer.whenIdle();
} finally {
  writer.close();
}
assert.ok(calls.every((url) => url === 'http://127.0.0.1:11434/api/tags'));
calls.length = 0;
const server = await startPersonalRag(file, {
  reranker: async () => {
    calls.push('reranker');
    throw new Error('Unexpected reranking');
  },
});
try {
  const { hostname, port } = new URL(server.origin);
  assert.equal(hostname, '127.0.0.1');
  const child = spawn(join(home, 'ReaderChecks'), ['--shelf-roundtrip', cloudRoot], {
    env: { ...process.env, READER_RAG_LOOPBACK: '1' },
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  // Keep the temporary device secret out of command arguments and logs.
  child.stdin.end(JSON.stringify({ port: Number(port), token }));
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.deepEqual(calls, []);
} finally {
  await server.close();
}
