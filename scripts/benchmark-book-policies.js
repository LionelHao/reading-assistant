import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createLibrary } from '../src/main/library.js';
import { createShelfSearch } from '../src/main/shelf-search.js';
import { createChapterStudy } from '../src/main/chapter-study.js';
import { createDiscussionStore } from '../src/main/discussion-store.js';
import { createDiscussions } from '../src/main/discussion.js';
import { modelConfiguration } from '../src/main/model-settings.ts';
import { citationNumbers } from '../src/shared/citations.js';
import { expandedBookCases } from './fixtures/book-expanded-cases.js';

const [pdf, root, output, ...flags] = process.argv.slice(2);
assert.ok(pdf && root && output, '用法：node scripts/benchmark-book-policies.js <教材PDF> <隔离书架> <结果JSON> [--adaptive-only] [--cases=P1,F1]');
assert.ok(flags.every(flag => flag === '--adaptive-only' || flag.startsWith('--cases=')), '可选参数为 --adaptive-only 和 --cases=P1,F1。');
const adaptiveOnly = flags.includes('--adaptive-only');
const filter = flags.find(flag => flag.startsWith('--cases='));
const requested = filter ? new Set(filter.slice('--cases='.length).split(',')) : null;
const cases = requested ? expandedBookCases.filter(entry => requested.has(entry.id)) : expandedBookCases;
assert.ok(cases.length && (!requested || cases.length === requested.size), '至少指定一个有效题号。');
const repo = fileURLToPath(new URL('../', import.meta.url));
try { loadEnvFile(join(repo, '.env')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
assert.ok(modelConfiguration().apiKey, '请使用已配置的模型。');
await mkdir(root, { recursive: true, mode: 0o700 });

// 历史补丁只适用于上一轮评测时的源码。新代码可单独运行并与历史证据对照。
const old = adaptiveOnly ? null : await mkdtemp(join(root, 'legacy-'));
try {
  if (old) {
    await cp(join(repo, 'src'), join(old, 'src'), { recursive: true });
    await cp(join(repo, 'package.json'), join(old, 'package.json'));
    await symlink(join(repo, 'node_modules'), join(old, 'node_modules'));
    const patch = fileURLToPath(new URL('./fixtures/book-summary-eager.patch', import.meta.url));
    execFileSync('git', ['apply', patch], { cwd: old });
  }
  const library = createLibrary(join(root, 'library'));
  const { item: book } = await library.addFile(pdf);
  const { body } = await library.text(book.id);
  const indexPath = join(root, 'indexes', 'shelf.sqlite3');
  const shelf = createShelfSearch(indexPath, library);
  const study = createChapterStudy(join(root, 'indexes', 'chapter-study.sqlite3'), library, shelf);
  await shelf.refresh();
  for (let n = 0; n < 130; n += 1) {
    const info = shelf.status();
    if (info.books.ready && info.total && info.indexed === info.total && info.mode === 'hybrid') break;
    await setTimeout(1000);
  }
  const index = shelf.status();
  assert.ok(index.books.ready && index.total > 0 && index.total === index.indexed && index.mode === 'hybrid',
    '评测必须使用完整的 BGE-M3 原文索引。');
  if (study.view(book.id).ready !== 9) {
    await study.start(book.id);
    for (let n = 0; n < 300; n += 1) {
      const state = study.view(book.id);
      if (state.ready === 9) break;
      if (!state.chapters.some(chapter => ['queued', 'running'].includes(chapter.state))) {
        throw new Error('章节提炼未完成。');
      }
      await setTimeout(1000);
    }
  }
  assert.equal(study.view(book.id).ready, 9);
  const projects = { search: async () => ({ hits: [], note: '此评测限定同一本书。' }) };
  const store = createDiscussionStore(join(root, 'expanded-discussions'));
  const adaptive = createDiscussions({ library, shelf, chapterStudy: study, store, projects });
  const arms = { adaptive };
  if (old) {
    const oldModule = name => import(pathToFileURL(join(old, 'src', 'main', name)));
    const { createShelfSearch: legacySearch } = await oldModule('shelf-search.js');
    const { createDiscussions: legacyDiscussions } = await oldModule('discussion.js');
    const oldShelf = legacySearch(indexPath, library);
    await oldShelf.refresh();
    for (let n = 0; n < 20 && oldShelf.status().mode !== 'hybrid'; n += 1) await setTimeout(200);
    assert.equal(oldShelf.status().mode, 'hybrid');
    assert.equal(oldShelf.status().indexed, index.indexed);
    arms.eager = legacyDiscussions({ library, shelf: oldShelf, chapterStudy: study, store, projects });
  }
  const ids = new Set(expandedBookCases.map(entry => entry.id));
  assert.equal(ids.size, expandedBookCases.length);

  const compact = text => text.normalize('NFKC').replace(/\s+/gu, '');
  const textMatches = (text, pattern) => pattern.test(text) || pattern.test(compact(text));
  const supports = (source, target) => source.page >= target.from && source.page <= target.to &&
    textMatches(source.text, target.text);
  function selection([page, needle]) {
    const text = body.pages[page - 1];
    // 通过字符位置映射兼容 PDF 文字层插入的空白，保留实际原文。
    let normalized = '';
    const positions = [];
    for (let i = 0; i < text.length; i += 1) {
      const char = compact(text[i]);
      normalized += char;
      for (let j = 0; j < char.length; j += 1) positions.push(i);
    }
    const match = needle.exec(normalized);
    assert.ok(match, `第 ${page} 页无法定位选区`);
    const position = positions[match.index];
    const start = Math.max(0, position - 115);
    const end = Math.min(text.length, position + 220);
    return { page, start, end, text: text.slice(start, end), scroll: 0 };
  }
  for (const entry of cases) {
    for (const target of entry.needs) {
      assert.ok(body.pages.slice(target.from - 1, target.to).some(text => textMatches(text, target.text)),
        `${entry.id} 的预标注原文不存在于第 ${target.from}–${target.to} 页`);
    }
    if (entry.selection) selection(entry.selection);
  }

  // 在计时前预热本机摘要向量。
  await shelf.searchBook(book.id, [{ query: '想弄清正文里如何把一堆小窗口换一种方法放进计算' }],
    AbortSignal.timeout(25_000), { notes: () => study.ready(book.id) });
  const result = { model: modelConfiguration().model, index, studyChapters: 9, cases: [] };
  let cursor = 0;

  function outlineUnit(path) {
    const chapter = path?.split(' / ')[0];
    return chapter?.match(/^第\s*\d+\s*章|^附录\s*[A-Z]/iu)?.[0].replace(/\s+/gu, '');
  }

  async function run(entry, arm) {
    const app = arms[arm];
    const anchor = entry.selection ? selection(entry.selection) : { scope: 'document', text: '', page: null, scroll: 0 };
    const session = entry.selection ? await app.create(book.id, anchor) : await store.create(book.id, anchor);
    const started = performance.now();
    const prompts = entry.lead ? [entry.lead, entry.question] : [entry.question];
    let answer;
    for (const prompt of prompts) {
      answer = await app.ask(session.id, prompt, null, () => {}, AbortSignal.timeout(125_000));
      if (answer.turns.at(-1).state !== 'complete') break;
    }
    const turn = answer.turns.at(-1);
    const numbers = citationNumbers(turn.reply);
    const cited = turn.sources.filter(source => numbers.has(source.number));
    const measure = sources => entry.needs.map(target => sources.some(source => supports(source, target)));
    return {
      text: turn.reply, state: turn.state, error: turn.error, elapsedMs: Math.round(performance.now() - started),
      leadsCompleted: answer.turns.length - 1,
      retrieved: measure(turn.sources), cited: measure(cited),
      candidates: turn.sources.map(({ number, page, sectionPath, text }) => ({ number, page, sectionPath, text })),
      citedPages: cited.map(source => source.page),
      citedUnits: [...new Set(cited.map(source => outlineUnit(source.sectionPath)).filter(Boolean))],
      scopeRespected: !entry.selection || (!turn.lookups?.length && !turn.bookLookups?.length &&
        turn.sources.every(source => source.page === anchor.page && source.text === anchor.text.trim())),
      notes: turn.bookLookups?.filter(lookup => lookup.suggestedChapter).length || 0,
      modelRuns: answer.turns.flatMap(item => item.modelRuns || []),
    };
  }

  // 奇偶题交替执行顺序，避免同一版本总是吃到模型前缀缓存。
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let i = cursor++; i < cases.length; i = cursor++) {
      const entry = cases[i];
      const row = { id: entry.id, kind: entry.kind, question: entry.question, lead: entry.lead,
        overview: entry.overview, absent: entry.absent, needs: entry.needs.map(({ from, to, text }) => [from, to, text.source]) };
      const order = adaptiveOnly ? ['adaptive'] : i % 2 ? ['adaptive', 'eager'] : ['eager', 'adaptive'];
      for (const arm of order) row[arm] = await run(entry, arm);
      result.cases[i] = row;
      console.log(entry.id, ...(adaptiveOnly ? ['adaptive'] : ['eager', 'adaptive']).map(arm => [
        row[arm].state, row[arm].cited.filter(Boolean).length, row[arm].modelRuns.length,
      ].join('/')));
    }
  }));
  await writeFile(output, JSON.stringify(result, null, 2) + '\n');
  console.log('结果', output);
} finally {
  if (old) await rm(old, { recursive: true, force: true });
}
