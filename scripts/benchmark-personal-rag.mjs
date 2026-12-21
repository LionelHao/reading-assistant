// Synthetic queries are the only permitted inputs. Never read the user's app home, model settings or .env.
import './offline-env.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShelfSearch } from '../src/main/shelf-search.js';
import * as scoring from '../src/main/ai/rag/rerank.ts';

const [target, optIn] = process.argv.slice(2);
if (!['desktop', 'service'].includes(target) || optIn !== '--local-bge') {
  throw new Error('需确认本机模型预算后运行 desktop 或 service --local-bge');
}
const cases = [
  ['夜航', '航标灯用不同的闪光节奏帮助水手在黑夜识别航道。', '夜间怎样辨别航道？'],
  ['盐田', '海水在浅池里蒸发，盐分结晶后可以收集食盐。', '为什么盐田能产盐？'],
  ['年轮', '春季树木生长快，木质部的浅色层与深色层形成一年一圈的年轮。', '怎样从树干推算树龄？'],
  ['潮汐', '月球引力是引发海洋周期性涨落的主要原因。', '为什么海水有规律地涨落？'],
  ['回声', '声波遇到山壁会反射，传回耳边时形成回声。', '山谷里的回声是怎样形成的？'],
  ['风帆', '帆面两侧的空气流速不同，压强差产生推动帆船的力。', '风如何推动帆船？'],
  ['候鸟', '候鸟迁徙时会参考星空和地球磁场来辨别方向。', '鸟类长途飞行时如何认路？'],
  ['露珠', '夜间叶片降温，接触叶面的水蒸气凝结成小水滴。', '清晨叶片上为什么有水滴？'],
  ['沙丘', '沙粒被风搬运，遇到障碍后沉积。'],
  ['桥梁', '拱桥把桥面承受的载荷传递到两端桥墩。'],
  ['云层', '湿润空气上升冷却后形成云。'],
  ['灯塔', '海边的白塔需要定期清理玻璃上的盐霜。'],
];
const hash = (data) => createHash('sha256').update(data).digest('hex');
const home = await mkdtemp(join(tmpdir(), 'personal-rag-benchmark-'));
try {
  await benchmark();
} finally {
  await rm(home, { recursive: true });
}

async function benchmark() {
  const root = join(home, 'books-v1');
  const items = [];
  const bodies = new Map();
  await mkdir(join(root, 'excluded'), { recursive: true });
  for (const [title, text] of cases) {
    const id = hash('txt\0' + text);
    const folder = join(home, 'library/documents', id);
    const item = { id, title, kind: 'txt', importedAt: '2026-12-20T00:00:00.000Z' };
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'info.json'), JSON.stringify(item));
    await writeFile(join(folder, 'body.json'), JSON.stringify({ text }));
    await writeFile(join(folder, 'original'), text);
    const packed = JSON.stringify({ id, title, kind: 'txt', pages: [text] });
    await mkdir(join(root, id));
    await writeFile(join(root, id, 'rag-v1.json'), packed);
    items.push({ ...item, created: item.importedAt, size: Buffer.byteLength(text), rag: hash(packed) });
    bodies.set(id, { body: { text } });
  }
  await writeFile(join(root, 'catalog.json'), JSON.stringify({ version: 1, books: items }));
  const library = { list: async () => ({ items }), text: async (id) => bodies.get(id) };
  const realFetch = globalThis.fetch;
  let embeddings = 0,
    reranks = 0,
    successes = 0;
  let firstEmbedMs;
  globalThis.fetch = async (url, init) => {
    if (!['http://127.0.0.1:11434/api/tags', 'http://127.0.0.1:11434/api/embed'].includes(String(url)))
      throw new Error('blocked');
    if (String(url).endsWith('/embed') && ++embeddings > 46) throw new Error('budget');
    const start = performance.now();
    const response = await realFetch(url, init);
    if (String(url).endsWith('/embed')) firstEmbedMs ??= performance.now() - start;
    return response;
  };
  const live = target === 'service';
  const worker = live ? scoring.createWarmReranker() : null;
  const scorer = async (q, texts, signal) => {
    if (++reranks > 14 || texts.length > 8) throw new Error('budget');
    const results = await (worker?.score ?? scoring.localReranker)(q, texts, signal);
    successes++;
    return results;
  };

  const shelf = createShelfSearch(join(home, 'indexes/shelf.sqlite3'), library);
  const start = performance.now();
  await shelf.refresh();
  await shelf.whenIdle();
  const indexMs = performance.now() - start;
  if (shelf.status().indexed !== cases.length) throw new Error('未完成嵌入');
  const ids = items.map((item) => item.id);
  let server;
  const tokens = Object.fromEntries(
    ['keyword', 'hybrid', 'semantic', 'deep'].map((mode) => [mode, randomBytes(32).toString('base64url')]),
  );
  try {
    let client;
    if (live) {
      const { startFixture } = await import('./fixtures/rag-service.js');
      server = await startFixture({ home, tokens, documents: ids, reranker: scorer });
      client = async (query, mode) => {
        const response = await realFetch(server.origin + '/v1/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens[mode] },
          body: JSON.stringify({ query, mode, scope: 'shelf', requestId: randomUUID(), limit: 7 }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error.code);
        return { hits: result.evidence, degraded: result.degraded };
      };
    } else {
      shelf.close();

      for (const mode of ['keyword', 'hybrid', 'deep']) {
        const instance = createShelfSearch(
          join(home, 'indexes/shelf.sqlite3'),
          library,
          mode === 'deep' ? { reranker: scorer } : {},
        );
        await instance.refresh();
        await instance.whenIdle();

        await run(mode, async (query) => ({
          hits: await instance.search(query, {
            semantic: mode !== 'keyword',
            allowedDocuments: ids,
            limit: 7,
            perDocumentLimit: 3,
            distinctPages: true,
          }),
          degraded: [],
        }));
        instance.close();
      }
    }
    if (live) for (const mode of ['keyword', 'semantic', 'hybrid', 'deep']) await run(mode, client);
  } finally {
    console.log(
      JSON.stringify({
        target,
        indexMs,
        firstEmbedMs,
        embeddings,
        reranks,
        successes,
        peakNodeKiB: process.resourceUsage().maxRSS,
      }),
    );
    await server?.close();
    worker?.close();
    shelf.close();
  }
  async function run(mode, client) {
    const timings = [],
      orders = [],
      faults = [];
    let correct = 0,
      top3 = 0;
    const cpu = process.cpuUsage();
    for (let i = -1; i < 8; i++) {
      const item = Math.max(i, 0);
      const before = performance.now();
      const { hits, degraded } = await client(cases[item][2], mode);
      timings.push(Math.round((performance.now() - before) * 100) / 100);
      const order = hits.map((h) => ids.indexOf(h.document));
      if (degraded.length) faults.push([i, degraded]);
      if (i >= 0) {
        orders.push(order);
        if (order[0] === i) correct++;
        if (order.slice(0, 3).includes(i)) top3++;
      }
    }
    const { user, system } = process.cpuUsage(cpu);
    const sorted = timings.slice(1).sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        mode,
        firstMs: timings[0],
        warmMs: timings.slice(1),
        p50: sorted[3],
        p95: sorted[7],
        correct,
        top3,
        orders,
        faults,
        embeddings,
        reranks,
        successes,
        cpuMs: (user + system) / 1000,
        rssMiB: process.memoryUsage().rss / 1048576,
      }),
    );
  }
}
