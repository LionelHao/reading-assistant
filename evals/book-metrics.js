import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { expandedBookCases } from '../scripts/fixtures/book-expanded-cases.js';
import { citationNumbers } from '../src/shared/citations.js';
import { prompt } from '../src/main/ai/prompts/index.ts';

export const representative = ['L2', 'P2', 'D1', 'N1', 'F3', 'S1'];

export function selectCases(flags) {
  const options = flags.filter((flag) => flag !== '--adaptive-only');
  assert.ok(options.length <= 1, '一次只能指定一种评测范围。');
  const [option = '--representative'] = options;
  if (option === '--all') return expandedBookCases;
  assert.ok(
    option === '--representative' || option.startsWith('--cases='),
    '可选范围为 --representative、--cases= 或 --all。',
  );
  const ids = option === '--representative' ? representative : option.slice('--cases='.length).split(',');
  const cases = expandedBookCases.filter((entry) => ids.includes(entry.id));
  assert.ok(cases.length && cases.length === ids.length, '题号不存在、重复或为空。');
  return cases;
}

const compact = (text) => text.normalize('NFKC').replace(/\s+/gu, '');
export const textMatches = (text, pattern) => pattern.test(text) || pattern.test(compact(text));

/** Rebuild the exact PDF range before a model sees the selection. */
export function selectionFor(pages, [page, needle]) {
  const text = pages[page - 1];
  let normalized = '';
  const positions = [];
  for (let index = 0; index < text.length; index++) {
    const char = compact(text[index]);
    normalized += char;
    for (let j = 0; j < char.length; j++) positions.push(index);
  }
  const match = needle.exec(normalized);
  assert.ok(match, `第 ${page} 页无法定位选区`);
  const position = positions[match.index];
  const start = Math.max(0, position - 115);
  const end = Math.min(text.length, position + 220);
  return { page, start, end, text: text.slice(start, end), scroll: 0 };
}

/** Inspect actual wire messages in memory. A portable lookup is not proof of scope expansion. */
export function selectionRequestMatches(body, anchor, book, question) {
  try {
    const { messages, tools } = JSON.parse(body);
    if (tools?.length || messages.length !== 2) return false;
    const [system, user] = messages;
    if (system.role !== 'system' || system.content !== prompt('portable.answer') || user.role !== 'user')
      return false;
    return isDeepStrictEqual(JSON.parse(user.content), {
      question,
      currentDocument: book.title,
      evidence: [{ number: 1, title: book.title, page: anchor.page, text: anchor.text.trim() }],
    });
  } catch {
    return false;
  }
}

function anchorMatches(source, book, pages) {
  if (source.kind !== 'library' || source.document !== book.id || !Number.isSafeInteger(source.page))
    return false;
  const page = pages[source.page - 1];
  const start = source.sourceStart ?? source.start;
  const end = source.sourceEnd ?? source.end;
  return (
    typeof page === 'string' &&
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end > start &&
    end <= page.length &&
    source.text.length > 0 &&
    (page.slice(start, end) === source.text ||
      (source.sourceStart === undefined && page.slice(start, end).trim() === source.text))
  );
}

export function scoreTurn(entry, turn, book, pages, anchor, selectionChecks) {
  const numbers = citationNumbers(turn.reply);
  const cited = turn.sources.filter((source) => numbers.has(source.number));
  const measure = (sources) =>
    entry.needs.map((target) =>
      sources.some(
        (source) =>
          source.page >= target.from && source.page <= target.to && textMatches(source.text, target.text),
      ),
    );
  return {
    anchorsValid:
      numbers.size === cited.length && cited.every((source) => anchorMatches(source, book, pages)),
    retrieved: measure(turn.sources),
    cited: measure(cited),
    candidates: turn.sources.map(({ number, page, sectionPath, text }) => ({
      number,
      page,
      sectionPath,
      text,
    })),
    citedPages: cited.map((source) => source.page),
    citedUnits: [
      ...new Set(
        cited
          .map((source) =>
            source.sectionPath
              ?.split(' / ')[0]
              .match(/^第\s*\d+\s*章|^附录\s*[A-Z]/iu)?.[0]
              .replace(/\s+/gu, ''),
          )
          .filter(Boolean),
      ),
    ],
    scopeRespected:
      !entry.selection ||
      (selectionChecks.length === 1 &&
        selectionChecks[0] &&
        !turn.bookLookups?.length &&
        turn.sources.length === 1 &&
        turn.sources[0].page === anchor.page &&
        turn.sources[0].document === book.id &&
        turn.sources[0].text === anchor.text.trim()),
    // This heuristic only identifies replies to inspect. Semantic review is a separate acceptance step.
    ...(entry.absent && {
      gapSignal: /不足|缺[乏失少口]|无法|未(?:给|见|找到|提|提供|说明)|不能|没有|不含|未能|不包含/u.test(
        turn.reply,
      ),
    }),
    notes: turn.bookLookups?.filter((lookup) => lookup.suggestedChapter).length || 0,
  };
}

export function summarize(cases) {
  const results = cases.map((row) => row.adaptive);
  const models = results.flatMap((row) => row.modelRuns);
  const scored = results.filter((row) => row.cited.length);
  const total = (key) => models.reduce((sum, run) => sum + (run.usage?.[key] ?? 0), 0);
  const durations = results.map((row) => row.elapsedMs).sort((a, b) => a - b);
  return {
    scenarios: results.length,
    completed: results.filter((row) => row.state === 'complete').length,
    targets: scored.flatMap((row) => row.cited).length,
    retrieved: scored.flatMap((row) => row.retrieved).filter(Boolean).length,
    cited: scored.flatMap((row) => row.cited).filter(Boolean).length,
    scored: scored.length,
    fullyCited: scored.filter((row) => row.cited.every(Boolean)).length,
    invalidAnchors: results.filter((row) => !row.anchorsValid).length,
    scopeViolations: results.filter((row) => !row.scopeRespected).length,
    modelCalls: models.length,
    missingUsage: models.filter((run) => !run.usage).length,
    inputTokens: total('input'),
    outputTokens: total('output'),
    cacheReadTokens: total('cacheRead'),
    p50Ms: durations[Math.ceil(durations.length * 0.5) - 1],
    p95Ms: durations[Math.ceil(durations.length * 0.95) - 1],
  };
}
