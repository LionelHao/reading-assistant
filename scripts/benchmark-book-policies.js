import '../src/main/ai/observability/bootstrap.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { createLibrary } from '../src/main/library.js';
import { createShelfSearch } from '../src/main/shelf-search.js';
import { createChapterStudy } from '../src/main/chapter-study.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';
import { createPortableRag } from '../src/main/portable-rag.js';
import { createDiscussionTelemetry } from '../src/main/discussion-telemetry.ts';
import { flushMetrics } from '../src/main/ai/observability/metrics.ts';
import { modelConfiguration } from '../src/main/model-settings.ts';
import {
  scoreTurn,
  selectCases,
  selectionFor,
  selectionRequestMatches,
  summarize,
  textMatches,
} from '../evals/book-metrics.js';

const [pdf, root, output, ...flags] = process.argv.slice(2);
assert.ok(
  pdf && root && output,
  '用法：node scripts/benchmark-book-policies.js <教材PDF> <隔离书架> <结果JSON> [--representative|--cases=L2,P2|--all]',
);
const cases = selectCases(flags);
try {
  loadEnvFile(new URL('../.env', import.meta.url));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
// An isolated benchmark must not inherit a development session's full-content export.
process.env.READING_LANGSMITH_MODE = 'off';
assert.ok(modelConfiguration().apiKey, '请使用已配置的模型。');
await mkdir(join(root, 'runs'), { recursive: true, mode: 0o700 });
await access(dirname(output), constants.W_OK);
const outputExists = await lstat(output).catch((error) => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
assert.ok(!outputExists, '评测结果已经存在。请指定新的结果文件。');
const run = await mkdtemp(join(root, 'runs', 'book-'));
const library = createLibrary(join(root, 'library'));
const existing = await library.list();
assert.ok(existing.items.length <= 1, '请指定单书隔离书架，不要使用日常书架。');
const { item: book } = await library.addFile(pdf, undefined, existing.items[0]?.id);
const { body } = await library.text(book.id);
for (const entry of cases) {
  for (const target of entry.needs) {
    assert.ok(
      body.pages.slice(target.from - 1, target.to).some((text) => textMatches(text, target.text)),
      `${entry.id} 的预标注原文不存在于第 ${target.from}–${target.to} 页`,
    );
  }
  if (entry.selection) selectionFor(body.pages, entry.selection);
}

const shelf = createShelfSearch(join(root, 'indexes', 'shelf.sqlite3'), library);
await shelf.refresh();
for (let n = 0; n < 130; n++) {
  const info = shelf.status();
  if (info.books.ready && info.total && info.indexed === info.total && info.mode === 'hybrid') break;
  await setTimeout(1000);
}
const index = shelf.status();
assert.ok(
  index.books.ready && index.total > 0 && index.total === index.indexed && index.mode === 'hybrid',
  '评测必须使用完整的 BGE-M3 原文索引。',
);
const study = createChapterStudy(join(run, 'chapter-study.sqlite3'), library, shelf);
const projects = {
  snapshotVersion: async () => null,
  search: async () => ({ hits: [], note: '此评测限定同一本书。' }),
};
const portable = createPortableRag(library, projects);
const store = createDiscussionStore(join(run, 'discussions'));
const telemetry = createDiscussionTelemetry(join(run, 'telemetry', 'discussion-traces.jsonl'));

// Same warmup as the baseline. No automatic generation of chapter notes or archive suggestions.
await shelf.searchBook(
  book.id,
  [{ query: '想弄清正文里如何把一堆小窗口换一种方法放进计算' }],
  AbortSignal.timeout(25_000),
  { notes: [] },
);
const manifest = await readFile(new URL('../prompts/manifest.json', import.meta.url));
const result = {
  model: modelConfiguration().model,
  document: book.id,
  index,
  studyChapters: 0,
  promptManifestHash: createHash('sha256').update(manifest).digest('hex'),
  cases: [],
};

async function evaluate(entry) {
  const anchor = entry.selection
    ? selectionFor(body.pages, entry.selection)
    : { scope: 'document', text: '', page: null, scroll: 0 };
  const selectionChecks = [];
  let supplements = 0;
  const observations = {
    start(retry) {
      const trace = telemetry.start(retry);
      return {
        ...trace,
        event(name, attributes) {
          if (name === 'reading.supplement') supplements++;
          trace.event(name, attributes);
        },
        stage(name, attributes, work) {
          if (!entry.selection || name !== 'reading.model') return trace.stage(name, attributes, work);
          return trace.stage(name, attributes, (span) =>
            work(span, (exchange) => {
              selectionChecks.push(
                selectionRequestMatches(exchange.requestBody, anchor, book, entry.question),
              );
            }),
          );
        },
      };
    },
  };
  const app = createDiscussions({
    library,
    shelf,
    chapterStudy: study,
    store,
    projects,
    portable,
    telemetry: observations,
    useChapterNotes: false,
  });
  const session = entry.selection ? await app.create(book.id, anchor) : await store.create(book.id, anchor);
  const started = performance.now();
  let firstTextMs;
  let answer;
  for (const question of [entry.lead, entry.question].filter(Boolean)) {
    answer = await app.ask(
      session.id,
      question,
      null,
      (update) => {
        if (update.type === 'turn' && update.turn.reply)
          firstTextMs ??= Math.round(performance.now() - started);
      },
      AbortSignal.timeout(125_000),
    );
    if (answer.turns.at(-1).state !== 'complete') break;
  }
  const turn = answer.turns.at(-1);
  return {
    text: turn.reply,
    state: turn.state,
    error: turn.error,
    elapsedMs: Math.round(performance.now() - started),
    firstTextMs,
    supplements,
    leadsCompleted: answer.turns.length - 1,
    ...scoreTurn(entry, turn, book, body.pages, anchor, selectionChecks),
    modelRuns: answer.turns.flatMap((item) => item.modelRuns || []),
  };
}

let cursor = 0;
try {
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let i = cursor++; i < cases.length; i = cursor++) {
        const entry = cases[i];
        const adaptive = await evaluate(entry);
        result.cases[i] = {
          id: entry.id,
          kind: entry.kind,
          question: entry.question,
          lead: entry.lead,
          overview: entry.overview,
          absent: entry.absent,
          needs: entry.needs.map(({ from, to, text }) => [from, to, text.source]),
          adaptive,
        };
        console.log(
          entry.id,
          adaptive.state,
          adaptive.cited.filter(Boolean).length,
          adaptive.modelRuns.length,
        );
      }
    }),
  );
  result.summary = summarize(result.cases);
  await writeFile(output, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log('运行目录', run, '结果', output, result.summary);
  if (
    result.summary.completed !== cases.length ||
    result.summary.invalidAnchors ||
    result.summary.scopeViolations
  ) {
    process.exitCode = 1;
  }
} finally {
  await flushMetrics();
}
