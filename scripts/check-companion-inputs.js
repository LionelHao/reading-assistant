import { createHash } from 'node:crypto';
import { offlineOnly } from '../evals/companions/offline.js';
import { writeFileSync } from 'node:fs';
// Run in a separate process. The offline receiver blocks sockets and supplies only synthetic responses.
const output = process.argv[2];
if (!output || process.argv.length !== 3) throw Error('请指定一个新的请求指纹输出文件。');
const offline = offlineOnly();
const { loadDeck } = await import('../evals/companions/dataset.js');
const { execute } = await import('../evals/companions/run.js');
const { loadSuite } = await import('../evals/companions/comprehensive/dataset.js');
const { executeSuiteCase } = await import('../evals/companions/comprehensive/run.js');
const receive = globalThis.fetch;
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const rows = {};
let current;
globalThis.fetch = async (url, init) => {
  const b = JSON.parse(init.body);
  // The simulated web retrieval time is the only non-deterministic field in these requests.
  const last = b.messages.at(-1);
  if (typeof last.content === 'string' && last.content.includes('retrievedAt')) {
    const data = JSON.parse(last.content);
    for (const e of data.evidence ?? [])
      if (e.kind === 'web' && e.retrievedAt) e.retrievedAt = '2026-12-12T00:00:00.000Z';
    last.content = JSON.stringify(data);
  }
  current.push({ request: hash(b), messages: b.messages.map(hash), tools: hash(b.tools ?? []) });
  return receive(url, init);
};
for (const [size, deck, run] of [
  [96, loadDeck(), execute],
  [250, loadSuite(), executeSuiteCase],
]) {
  for (const card of deck) {
    current = rows[size + '-' + card.id] = [];
    const r = await run(card, offline);
    if (r.exception || offline.blocked) throw Error(card.id);
  }
  console.log(size, 'done');
}
writeFileSync(output, JSON.stringify(rows, null, 2) + '\n', { flag: 'wx' });
console.log(Object.keys(rows).length, Object.values(rows).flat().length, hash(rows));
