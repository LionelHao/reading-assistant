import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { hash } from '../../src/main/infrastructure/rag-catalog.ts';
import { startPersonalRag } from '../../src/main/bootstrap/personal-rag.js';

export async function startFixture({ home, tokens, documents, reranker }) {
  const file = join(home, 'server.json');
  await writeFile(
    file,
    JSON.stringify({
      home,
      cloudRoot: home,
      projectRoot: home,
      port: 0,
      devices: Object.entries(tokens).map(([id, token]) => ({
        id,
        tokenHash: hash(token),
        documents,
        projects: [],
      })),
    }),
    { flag: 'wx', mode: 0o600 },
  );
  return startPersonalRag(file, { reranker });
}
