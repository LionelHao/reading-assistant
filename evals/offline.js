import '../src/main/ai/observability/bootstrap.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiscussions } from '../src/main/discussion.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { noDiscussionTrace } from '../src/main/discussion-telemetry.ts';
import { createPortableRag } from '../src/main/portable-rag.js';
import { selectCases, selectionRequestMatches } from './book-metrics.js';

// This standalone process exercises the real graph and wire adapter. Synthetic evidence
// and a closed network stub test contracts only, never retrieval or answer quality.
process.env.READING_LANGSMITH_MODE = 'off';
process.env.DEEPSEEK_API_KEY = 'offline-fixture';
process.env.DEEPSEEK_BASE_URL = 'https://reading.invalid';
const book = { id: 'offline', kind: 'pdf', title: '合成教材' };
const pages = ['前文。仅这段可见。后文。', '第二页合成资料。', '第三页合成资料。'];
const library = {
  text: async () => ({ item: book, body: { pages } }),
  list: async () => ({ items: [book] }),
};
function source(page) {
  const text = pages[page - 1];
  return {
    kind: 'library',
    document: book.id,
    title: book.title,
    page,
    text,
    sourceStart: 0,
    sourceEnd: text.length,
  };
}
const root = await mkdtemp(join(tmpdir(), 'reading-offline-eval-'));
const store = createDiscussionStore(root);
const cases = selectCases(['--all']);
const stats = { scenarios: 0, turns: 0, simulatedRequests: 0, routes: {} };
const requests = [];
let unexpectedRequests = 0;
globalThis.fetch = async (url, options) => {
  // The trace client handles transport errors internally. Count attempts before throwing.
  if (String(url) !== 'https://reading.invalid/chat/completions') unexpectedRequests++;
  assert.equal(String(url), 'https://reading.invalid/chat/completions');
  const body = JSON.parse(options.body);
  requests.push(body);
  stats.simulatedRequests++;
  const tool = body.tool_choice?.function?.name;
  const input = JSON.parse(body.messages.at(-1).content);
  const evidence = input.evidence ?? [];
  const content = evidence.length ? evidence.map((hit) => `[${hit.number}]`).join('') : '原文不足。';
  const args =
    tool === 'rewrite_book_queries' ? { queries: ['替代检索词'] } : { queries: [{ query: '合成主题' }] };
  const delta = tool
    ? {
        tool_calls: [
          {
            index: 0,
            id: 'synthetic',
            type: 'function',
            function: { name: tool, arguments: JSON.stringify(args) },
          },
        ],
      }
    : { content };
  const frame = { choices: [{ delta, finish_reason: tool ? 'tool_calls' : 'stop' }] };
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
};

try {
  for (const entry of cases) {
    let lastRoute;
    let retrievals = 0;
    const telemetry = {
      start() {
        return {
          ...noDiscussionTrace,
          event(name, attributes) {
            if (name === 'reading.route') {
              lastRoute = attributes.route;
              stats.routes[lastRoute] = (stats.routes[lastRoute] ?? 0) + 1;
            }
          },
        };
      },
    };
    const shelf = {
      bookHeadings: () => [],
      searchBook: async (id, queries) => {
        assert.equal(id, book.id);
        retrievals++;
        const weak = entry.id === 'P2' && retrievals === 1;
        const empty = weak || entry.id === 'N1' || entry.id === 'N2';
        return queries.map(({ query }, index) => ({
          query,
          confident: !weak,
          sources: empty ? [] : [source(2 + (index % 2))],
        }));
      },
    };
    const chapterStudy = {
      overview: () => [{ title: '第一章', page: 2, ready: false, sources: [source(2)], summary: [] }],
    };
    const app = createDiscussions({
      library,
      shelf,
      chapterStudy,
      store,
      telemetry,
      useChapterNotes: false,
      portable: createPortableRag(library, {}),
    });
    const anchor = entry.selection
      ? { scope: 'selection', text: '仅这段可见。', page: 1, start: 3, end: 9 }
      : { scope: 'document', text: '', page: null };
    const session = await store.create(book.id, anchor);
    for (const question of [entry.lead, entry.question].filter(Boolean)) {
      requests.length = 0;
      lastRoute = null;
      const answer = await app.ask(session.id, question, null, () => {}, AbortSignal.timeout(5000));
      const turn = answer.turns.at(-1);
      assert.equal(turn.state, 'complete', entry.id + ' ' + turn.error);
      assert.ok(lastRoute, entry.id);
      assert.ok(requests.length >= 1 && requests.length <= 3, entry.id);
      if (entry.selection) {
        assert.equal(retrievals, 0);
        assert.equal(lastRoute, 'portable');
        assert.equal(requests.length, 1);
        assert.equal(selectionRequestMatches(JSON.stringify(requests[0]), anchor, book, question), true);
      }
      if (entry.overview) assert.equal(lastRoute, 'whole_book');
      if (entry.id === 'P2') {
        assert.equal(requests.length, 3);
        assert.equal(requests[1].tool_choice.function.name, 'rewrite_book_queries');
        assert.equal(retrievals, 2);
      }
      if (entry.id === 'N1' || entry.id === 'N2') assert.equal(turn.sources.length, 0);
      if (entry.lead && question === entry.question) {
        assert.ok(
          requests[0].messages.some((message) => message.role === 'user' && message.content === entry.lead),
        );
      }
      stats.turns++;
    }
    stats.scenarios++;
  }
  assert.equal(unexpectedRequests, 0, '离线评测不得尝试访问外部服务');
  console.log(JSON.stringify(stats));
} finally {
  await rm(root, { recursive: true, force: true });
}
