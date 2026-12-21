import { linkVaultRows } from './vault-catalog-links.ts';

interface VaultFile {
  path: string;
  raw: string;
  oid: string;
}

export interface VaultRow extends VaultFile {
  title: string;
  type: number;
  sub: string;
  date: string;
  body: string;
  readOnly: boolean;
  links: number[];
  incoming: number[];
}

const dayPattern = /^\d{4}-\d{2}-\d{2}$/u;
const daily = /^Daily\/(\d{4}-\d{2}-\d{2})\.md$/u;
const quick = '00-Inbox/随手记.md';
const templatePath = '90-Meta/templates/日记模板.md';
const round = /^20-Areas\/阅读\/书籍\/([^/]+)\/讨论\/([^/]+)\/第(\d+)轮\.md$/u;

function validDay(day: string) {
  if (!dayPattern.test(day)) return false;
  const d = new Date(day);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

/** Only existing ordinary notes may be edited. The host separately limits new file destinations. */
export function editableVaultPath(path: string): boolean {
  if (typeof path !== 'string' || path.length > 1024 || !path.endsWith('.md')) return false;
  const parts = path.split('/');
  const name = parts.at(-1)?.slice(0, -3);
  if (!name || !name.trim() || name.startsWith('_') || /^(?:蓝图|验收记录|原题|规范)$/u.test(name))
    return false;
  for (const part of parts) {
    const key = part.normalize('NFKC');
    if (
      !key ||
      key.startsWith('.') ||
      key.endsWith('.') ||
      key.trim() !== key ||
      /[\p{Cc}\p{Cf}\\/:*?"<>|#\[\]]|%[\da-f]{2}/iu.test(key) ||
      /^(?:agents|readme|skill|claude|instructions|rules)\.md$/iu.test(key) ||
      /^(?:讨论|观点|验收记录|历史版本|原题|面试经验|题库|模板|规范|归档|蓝图|clippings)$/iu.test(key) ||
      /\.parts$/iu.test(key)
    )
      return false;
  }
  const [root] = parts;
  if (root === 'Daily') return validDay(daily.exec(path)?.[1] ?? '');
  if (root === '00-Inbox') return parts.length === 2;
  if (root === '10-Projects') return parts.length === 3 && name !== '资料';
  if (root === '50-Atlas') return parts.length === 2 && name.startsWith('MOC');
  return root === '30-Knowledge' && parts.length >= 2;
}

function category(path: string): [number, string] {
  const [root, dir, ...rest] = path.split('/');
  const sub = rest.length ? dir : '未分组';
  switch (root) {
    case '00-Inbox':
      return [2, path === quick ? '随手记' : dir === 'Clippings' ? '网页剪藏' : sub];
    case 'Daily': {
      const date = daily.exec(path)?.[1] ?? '';
      return [1, validDay(date) ? date.slice(0, 7) : '其他日记'];
    }
    case '10-Projects':
      return [4, sub];
    case '20-Areas':
      if (dir !== '阅读') return [5, sub];
      if (round.test(path)) return [3, '逐轮讨论'];
      if (/^20-Areas\/阅读\/书籍\/[^/]+\/资料\.md$/u.test(path)) return [3, '书籍与文章'];
      return [3, path.includes('/讨论/') ? '讨论归档' : '其他阅读笔记'];
    case '30-Knowledge':
      return [0, rest.length ? dir : '独立笔记'];
    case '50-Atlas':
      return [6, dir.startsWith('MOC') ? '主题地图' : '索引与指南'];
    case '90-Meta':
      return [7, dir === 'templates' ? '模板' : dir === 'skills' ? '技能' : '规范'];
    default:
      return [7, dir ? root : '仓库说明'];
  }
}

function unquote(value: string) {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return value.replace(/^'(.*)'$/u, '$1').replaceAll("''", "'");
}

// Read only simple scalar fields and alias lists. Never round-trip frontmatter through the display model.
function metadata(raw: string) {
  const text = raw.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  const match = /^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)/mu.exec(text);
  const fields = new Map<string, string>();
  const aliases: string[] = [];
  if (!match || match.index !== 0) return { body: text, fields, aliases };
  let inAliases = false;
  for (const line of match[1].split('\n')) {
    const entry = /^([\w-]+):[ \t]*(.*)$/u.exec(line);
    if (entry) {
      const [, key, value] = entry;
      inAliases = key === 'aliases' || key === 'alias';
      if (inAliases) {
        for (const alias of value.replace(/^\[(.*)\]$/u, '$1').split(',')) {
          aliases.push(unquote(alias.trim()));
        }
      } else fields.set(key, unquote(value.trim()));
    } else if (inAliases && /^\s*-\s+/u.test(line)) {
      aliases.push(unquote(line.replace(/^\s*-\s+/u, '').trim()));
    } else if (line.trim()) inAliases = false;
  }
  return { body: text.slice(match[0].length), fields, aliases };
}

function uniqueTitles(rows: VaultRow[]) {
  const totals = new Map<string, number>(),
    counters = new Map<string, number>(),
    used = new Set<string>();
  for (const { title } of rows) totals.set(title, (totals.get(title) ?? 0) + 1);
  for (const row of rows) {
    const title = row.title;
    if (totals.get(title) === 1) continue;
    const group = row.type === 2 ? '剪藏' : row.sub === '书籍与文章' ? '资料' : row.sub;
    const base = title + ' · ' + group;
    const suffix = row.type === 3 && row.sub === '逐轮讨论' ? title.lastIndexOf(' · 讨论 ') : -1;
    let n = counters.get(base) ?? 0;
    do {
      n++;
      row.title =
        suffix >= 0 ? title.slice(0, suffix) + ' · 资料 ' + n + title.slice(suffix) : base + ' ' + n;
    } while (totals.has(row.title) || used.has(row.title));
    counters.set(base, n);
    used.add(row.title);
  }
}

export function vaultCatalog(files: VaultFile[], paths: string[]) {
  const names: string[][] = [];
  const sessions = new Map<string, Map<string, number>>();
  const rows = files.map((file): VaultRow => {
    const { path, raw } = file;
    const [type, sub] = category(path);
    const stem = path.slice(path.lastIndexOf('/') + 1, -3);
    const { fields, body, aliases } = metadata(raw);
    const heading = /^#[ \t]+(.+)$/mu.exec(body);
    let title =
      (fields.get('title') || heading?.[1] || stem)
        .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
        .replace(/[\[\]#|<>\p{Cc}]/gu, '')
        .trim()
        .slice(0, 180) || stem;
    const turn = round.exec(path);
    if (turn) {
      const [, book, session, num] = turn;
      const group = sessions.get(book) ?? new Map<string, number>();
      sessions.set(book, group);
      if (!group.has(session)) group.set(session, group.size + 1);
      title =
        book.replace(/-[\da-f]{12}$/iu, '') +
        ' · 讨论 ' +
        group.get(session) +
        ' · 第 ' +
        Number(num) +
        ' 轮';
    } else if (type === 1) title = stem;
    else if (path === quick) title = '随手记';
    else if (type === 4 && path.includes('/讨论/')) title = sub + ' · 项目讨论';
    const date =
      type === 1
        ? (daily.exec(path)?.[1] ?? '')
        : (['updated', 'date', 'created']
            .map((field) => fields.get(field)?.slice(0, 10) ?? '')
            .find(validDay) ?? '');
    names.push([stem, title].concat(aliases));
    // Keep a heading if it contains a link. It may be the source of a backlink.
    const display =
      heading && !body.slice(0, heading.index).trim() && !heading[0].includes('[')
        ? body.slice(heading.index + heading[0].length).replace(/^\n+/u, '')
        : body;
    return {
      ...file,
      title,
      type,
      sub,
      body: display,
      date: validDay(date) ? date : '',
      readOnly: !editableVaultPath(path),
      links: [],
      incoming: [],
    };
  });
  uniqueTitles(rows);
  const attachments = linkVaultRows(rows, names, paths);
  return { rows, attachments, template: files.find((file) => file.path === templatePath)?.raw ?? '' };
}
