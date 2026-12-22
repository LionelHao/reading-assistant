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
import { highlightService, sourceAccess } from '../../src/main/bootstrap/highlights.js';
import { connectWorkspace } from '../../src/main/bootstrap/workspace.js';
import { createDiscussionStore } from '../../src/main/discussion-store.js';
import { createDiscussionQuality } from '../../src/main/application/discussion-quality.ts';
import { createQualityFiles } from '../../src/main/infrastructure/discussion-quality.ts';
import { createDiscussions } from '../../src/main/discussion.js';
import { createLibrary } from '../../src/main/library.js';
import { createShelfSearch } from '../../src/main/shelf-search.js';

const home = process.argv[2];
const cloudRoot = join(home, 'cloud');
const manifest = JSON.parse(await readFile(join(cloudRoot, 'books-v1/catalog.json'), 'utf8'));
const documents = manifest.books.map(({ id }) => id);
assert.equal(documents.length, 3);
const epub = JSON.parse(await readFile(join(cloudRoot, 'books-v1/epubs-v1.json'), 'utf8')).books[0];
assert.equal(epub.kind, 'epub');
documents.push(epub.id);
const token = randomBytes(32).toString('base64url');
const personal = randomBytes(32).toString('base64url');
const file = join(home, 'server.json');
const devices = [{ id: 'fixture-phone', tokenHash: hash(token), documents, projects: [] }];
devices.push({ id: 'personal', tokenHash: hash(personal), documents: [], projects: [], personal: true });
await writeFile(file, JSON.stringify({ home, cloudRoot, projectRoot: home, port: 0, devices }), {
  mode: 0o600,
  flag: 'wx',
});

// Prohibit fetch even during index creation. Only the Swift child uses the
// network, restricted in code to the ephemeral port on 127.0.0.1 below.
const calls = [];
const synthetic = [];
globalThis.fetch = async (url) => {
  if (String(url) === 'https://reading.invalid/chat/completions') {
    synthetic.push('reply');
    const delta = { content: '共用回复。' };
    const packet = { choices: [{ delta, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(packet) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  }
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
const store = createDiscussionStore(join(home, 'shared-test'));
process.env.DEEPSEEK_BASE_URL = 'https://reading.invalid';
process.env.DEEPSEEK_API_KEY = 'offline-fixture';
const companionSettings = {
  read: async () => ({ defaultId: 'wenchuan', sources: {} }),
  status: () => ({
    profiles: [{ id: 'wenchuan', name: '问川', description: '合成伙伴' }],
    preferences: { defaultId: 'wenchuan' },
  }),
};
const library = createLibrary(join(home, 'library'));
const access = sourceAccess({ store, library, getWriting: () => null });
const discussions = createDiscussions({ store, companionSettings, library, highlightAccess: access });
const highlights = highlightService({ home, store, discussions, access, companionSettings, library });
const { body } = await library.text(epub.id);
const start = body.text.indexOf('云雀归巢');
assert.ok(start >= 0);
await highlights.change({
  type: 'mark',
  mark: {
    sourceId: epub.id,
    title: epub.title,
    kind: 'book',
    color: 'yellow',
    parts: [{ start, end: start + 4, text: '云雀归巢' }],
  },
});

const closeWorkspace = await connectWorkspace(file, home, {
  highlights,
  discussions,
  quality: createDiscussionQuality(store, createQualityFiles(join(home, 'quality-test'))),
  companionSettings,
  writing: { list: () => ({ items: [] }) },
  vault: { open: () => ({ title: '合成个人库' }) },
});
assert.ok(closeWorkspace);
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
  child.stdin.end(JSON.stringify({ port: Number(port), token, personal }));
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(synthetic, ['reply', 'reply', 'reply']);
  const records = await store.all();
  assert.equal(records.length, 3);
  assert.equal(records.filter((s) => !s.highlight).length, 2);
  assert.equal(records.find((s) => s.highlight)?.turns[0].personalHighlights.refs.length, 2);
  const reopened = await highlights.read();
  assert.equal(reopened.drafts.length, 1);
  assert.equal(reopened.drafts[0].question, '等回到桌面继续');
} finally {
  closeWorkspace();
  await server.close();
}
