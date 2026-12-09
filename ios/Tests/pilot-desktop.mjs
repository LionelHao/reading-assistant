// Invoked between the two native passes in check.sh --pilot-roundtrip.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createLibrary } from '../../src/main/library.js';
import { createDiscussionStore } from '../../src/main/discussion-store.js';
import { createDiscussions } from '../../src/main/discussion.js';
import { createPilotSync, pilot } from '../../src/main/icloud-pilot.js';

const [folder, profile] = process.argv.slice(2);
const library = createLibrary(join(profile, 'library'));
const store = createDiscussionStore(join(profile, 'discussions'));
const sync = createPilotSync(folder, library, store);
const result = await sync();
assert.equal(result.received, 1);
const bytes = await library.original(pilot.document);
assert.deepEqual(bytes, await readFile(new URL('../../src/shared/cloud-pilot/云盘试读.pdf', import.meta.url)));
const [session] = await store.list(pilot.document);
const question = '请用一句话重述选区，并用 [1] 引用原文。';
if (!process.argv.includes('--live')) {
  process.env.DEEPSEEK_API_KEY = 'pilot-offline-test';
  globalThis.fetch = async () => {
    const choices = [{ delta: { content: '晨雾散去后，河面露出了三座石桥 [1]。' }, finish_reason: 'stop' }];
    return new Response('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  };
}
const discussions = createDiscussions({ library, store, selectionOnlyDocument: pilot.document });
const saved = await discussions.ask(session.id, question, null, () => {}, AbortSignal.timeout(90000));
assert.equal(saved.turns.length, 2);
for (const turn of saved.turns) {
  assert.equal(turn.state, 'complete', turn.error);
  assert.match(turn.reply, /\[1\]/u);
  assert.equal(turn.sources[0].page, 1);
  assert.equal(turn.sources[0].text, session.anchor.text);
  assert.equal(turn.sources[0].document, pilot.document);
}
const unrelated = await store.create('different-document', session.anchor);
await store.update(unrelated.id, s => s.turns.push({ ...saved.turns[1], id: crypto.randomUUID() }));
assert.equal((await sync()).sent, 1);
const replay = await createPilotSync(folder, library, store)();
assert.equal(replay.received + replay.sent, 0);
assert.equal((await readdir(folder)).length, 4);
console.log('PASS desktop imported the PDF byte-for-byte, appended a cited answer, skipped another book and deduplicated on restart');
