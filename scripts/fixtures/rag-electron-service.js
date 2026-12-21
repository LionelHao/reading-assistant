import assert from 'node:assert/strict';
import { startPersonalRag } from '../../src/main/bootstrap/personal-rag.js';

// Same digest and unit direction as the Electron smoke host. This process
// runs from the temporary app copy with no installed desktop data or keys.
globalThis.fetch = async (url, init) => {
  if (url === 'http://127.0.0.1:11434/api/tags')
    return Response.json({ models: [{ name: 'bge-m3:latest', digest: 'fixture-digest' }] });
  assert.equal(url, 'http://127.0.0.1:11434/api/embed');
  const { input } = JSON.parse(init.body);
  return Response.json({ embeddings: input.map(() => Array(1024).fill(1)) });
};
assert(process.send);
const app = await startPersonalRag(process.argv[2]);
process.once('disconnect', () => void app.close());
process.send(app.origin);
