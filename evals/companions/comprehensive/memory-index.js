import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { discussionRecord } from '../../../src/main/archive-format.js';
import { speechTranscript } from '../../../src/main/domain/companions.ts';
import { roster } from '../../../src/main/ai/prompts/companions.ts';

// Keep the pre-sort position map on the audit side. The retrieval port only
// receives expanded discussions with fresh ids, never a case key or position.
export function expand(window, count) {
  return window.sessions.slice(0, count).map(({ date, speaker, text }) => {
    const { book, turns } = window.texts[text];
    return { book, date, speaker, turns };
  });
}

export function linkedHistory(lines) {
  const records = new Map();
  for (const line of lines) {
    const match = /^([A-Z])(\d+) · (\d{4}-\d{2}-\d{2})《([^》]+)》 · 读者「(.+)」 (\S+)「(.+)」$/u.exec(line);
    if (!match) throw Error('长期问题的合成历史无效。');
    const [, group, round, date, book, reader, speaker, partner] = match;
    const row = records.get(group) ?? { book, date, speaker, turns: [] };
    if (
      Number(round) !== row.turns.length + 1 ||
      book !== row.book ||
      date !== row.date ||
      speaker !== row.speaker
    )
      throw Error('长期问题的合成场次不一致。');
    row.turns.push({ reader, partner });
    records.set(group, row);
  }
  return [...records.values()];
}

function oldTurn({ reader, partner }, name, date) {
  const profile = roster.find((p) => p.name === name);
  const speeches = [
    { id: randomUUID(), phase: 'first', partnerId: profile.id, name, text: partner, state: 'complete' },
  ];
  return {
    id: randomUUID(),
    question: reader,
    speeches,
    reply: speechTranscript(speeches),
    state: 'complete',
    sources: [],
    createdAt: date + 'T12:00:00.000Z',
  };
}

const sha = 'e'.repeat(40);
function archived(session, title, turn, i) {
  const folder = '20-Areas/阅读/书籍/' + title + '-' + session.document.slice(0, 12);
  const [file] = discussionRecord(
    { ...session, sessionId: session.id, index: i, turn },
    { folder, text: folder + '/全文.txt' },
  );
  const lines = file.bytes.toString().trimEnd().split('\n');
  const oid = createHash('sha1')
    .update('blob ' + file.bytes.length + '\0')
    .update(file.bytes)
    .digest('hex');
  return {
    path: file.path,
    oid,
    sha,
    matched: i === 0,
    standalone: true,
    locator: 'L' + (lines.indexOf('### 提问') + 1) + '-L' + lines.length,
    date: turn.createdAt.slice(0, 10),
  };
}

const script = fileURLToPath(new URL('./memory-discovery.py', import.meta.url));
const ranks = z
  .array(
    z.strictObject({
      id: z.uuid(),
      round: z.number().int().positive(),
      reason: z.string().min(1).max(100),
    }),
  )
  .max(3);
const flags = ['-I', '-B', '-S'];
const options = () => ({ env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 10000 });
let runtime;
function python() {
  if (runtime !== undefined) return runtime;
  for (const name of ['python3.12', 'python3', 'python3.13', 'python3.14']) {
    const result = spawnSync(
      name,
      [...flags, '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 3)'],
      options(),
    );
    if (result.error?.code === 'ENOENT' || result.status === 3) continue;
    if (result.status !== 0) throw Error('无法核验离线排序环境。');
    runtime = name;
    return runtime;
  }
  runtime = null;
  return runtime;
}

// Open-topic discovery receives only the current, scoped reader statements.
// Labels, positions, titles and previous speakers never enter this process.
function openReview(items) {
  const batch = items.map(({ id, date, version, turns }) => ({
    id,
    date,
    version,
    readers: turns.map((t) => t.question),
  }));
  const result = spawnSync(python(), [...flags, script], { ...options(), input: JSON.stringify(batch) });
  if (result.status !== 0) throw Error('离线无主题排序失败。');
  const chosen = ranks.parse(JSON.parse(result.stdout));
  if (new Set(chosen.map((v) => v.id)).size !== chosen.length) throw Error('离线排序返回重复场次。');
  return chosen.map(({ id, round, reason }) => {
    const item = items.find((v) => v.id === id);
    if (!item?.rows[round - 1]) throw Error('离线排序返回范围外的记录。');
    const rows = item.rows.map((row, i) => ({
      ...row,
      matched: i + 1 === round,
      ...(i + 1 === round && { reason }),
    }));
    return { ...item, rows };
  });
}

// Simulate ordinary lexical searches. With no compatible Python, fall back
// to standalone reader questions in date order and label this in the report.
function rank(items, query, options, fixed) {
  if (fixed) return items;
  if (!query && python()) return openReview(items);
  const terms = new Set([...query.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map((m) => m[1]));
  function score(item) {
    if (options.preferred?.includes(item.id)) return Infinity;
    const texts = item.turns.map((t) => t.question);
    if (!query)
      return texts.some((text) => /[?？]|怎么|怎样|如何|为什么|想不通|说不清|困惑/u.test(text)) ? 1 : 0;
    const overlap = Math.max(...texts.map((text) => [...terms].filter((term) => text.includes(term)).length));
    return overlap >= 2 ? overlap : 0;
  }
  return items
    .map((item) => ({ item, score: score(item) }))
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((e) => e.item);
}

export async function installArchive(h, input, fixed) {
  const items = [],
    lookups = [],
    positions = new Map(),
    docs = new Map();
  for (const entry of input.toSorted((a, b) => a.date.localeCompare(b.date))) {
    const { book, date, speaker, turns } = entry;
    if (!docs.has(book)) docs.set(book, randomBytes(32).toString('hex'));
    const local = await h.store.create(docs.get(book), { text: '', scope: 'document', page: null });
    const session = await h.store.update(local.id, (s) => {
      s.turns = turns.map((t) => oldTurn(t, speaker, date));
    });
    const rows = session.turns.map((t, i) => archived(session, book, t, i));
    items.push({
      id: session.id,
      version: session.document.slice(0, 12),
      title: book,
      speaker,
      date,
      rows,
      turns: session.turns,
    });
    positions.set(session.id, input.indexOf(entry) + 1);
  }
  let selected = [],
    ranking;
  h.deps.projects.recall = async (query, current, explicit, paths, signal, options) => {
    signal.throwIfAborted();
    lookups.push({ query, current, explicit, paths, options });
    if (!paths) {
      const eligible = items.filter(
        (item) =>
          item.id !== current &&
          (!options.from || item.date >= options.from) &&
          (!options.to || item.date <= options.to) &&
          !options.exclude.includes(item.id) &&
          !options.denyVersions?.includes(item.version) &&
          (!options.allowVersions || options.allowVersions.includes(item.version)),
      );
      selected = rank(eligible, query, options, fixed);
      ranking = fixed
        ? '固定材料'
        : options.preferred?.length
          ? '已确认关联'
          : query
            ? '模拟词项匹配'
            : python()
              ? '037 排序 · 模拟字频向量'
              : '模拟提问顺序 · 无兼容 Python';
      h.event('memory-index', {
        size: items.length,
        available: eligible.length,
        chosen: selected.length,
        ranking,
        reasons: selected.map((item) => item.rows.find((r) => r.matched)?.reason).filter(Boolean),
      });
    }
    const rows = selected.flatMap((item) => item.rows);
    return structuredClone(paths ? rows.filter((row) => paths.includes(row.path)) : rows);
  };
  h.deps.projects.vaultStatus = async () => ({ current: true, indexedSha: sha, mirrorSha: sha });
  return {
    items,
    positions,
    lookups,
    get ranking() {
      return ranking;
    },
    get selected() {
      return selected;
    },
  };
}
