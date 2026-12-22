import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const root = fileURLToPath(new URL('../../.companion-reports/natural-60/', import.meta.url));
export const version = 'natural60.1';
const source = 'e36878e1bbbb4951bbfdb1205f533aa64a2121d9921da1b97ede5a5f3bbd5401';
const target = join(root, 'source.json');
const sort = (v) =>
  Array.isArray(v)
    ? v.map(sort)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sort(v[k])]),
        )
      : v;
export const hash = (data) =>
  createHash('sha256')
    .update(JSON.stringify(sort(data)))
    .digest('hex');
export function save(file, data) {
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
}
export const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
export function verify(data) {
  const { hash: stamp, ...raw } = data;
  if (stamp !== source || hash(raw) !== source) throw Error('私有题册与冻结版本不符。');
  return data;
}
export function install(file) {
  const match = readFileSync(file, 'utf8').match(/id="rv-data" type="application\/json">([^]*?)<\/script>/u);
  if (!match) throw Error('请选择自然问法版的 index.html。');
  const data = verify(JSON.parse(match[1]));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (existsSync(target)) verify(read(target));
  else save(target, data);
}
export const labels = {
  P: '程序核对正文',
  L: '程序核对记录',
  V: '程序初判，歧义交 AI',
  S: 'AI 判定，必要时盲复判',
  H: '体验自愿观察',
};
export const checkText = (rule) =>
  rule.check.replace(/转人工|转人核对|转人|交人工/g, '交 AI 复核').replace(/人再核/g, '裁判再核');
export function catalog(data) {
  // Merge related stories before assigning folds. No title, excerpt or note path in Git.
  const groups = new Map();
  for (const q of data.cases) {
    const tokens = ['story:' + q.family];
    if (q.source.document) tokens.push('document:' + q.source.document);
    for (const match of q.required.join(' ').matchAll(/场次\s*([a-f0-9]{8})/g))
      tokens.push('session:' + match[1]);
    const connected = new Set([q.id, ...tokens.flatMap((k) => groups.get(k) || [])]);
    const group = [...connected].sort();
    for (const [k, ids] of groups) if (ids.some((id) => connected.has(id))) groups.set(k, group);
    for (const key of tokens) groups.set(key, group);
  }
  const cases = data.cases.map((q) => {
    const group = groups.get('story:' + q.family)[0];
    return {
      id: q.id,
      group,
      // Keep the distinct archival story in the holdout so all three domains are represented.
      fold: group === 'R04' || parseInt(hash(group).slice(0, 4), 16) % 3 === 0 ? 'holdout' : 'development',
      lab: q.lab || null,
      proof: q.proof,
      rules: q.rules.map((r) => [r.id, r.method, r.role]),
    };
  });
  return { version, source, cases };
}
export function loadSuite() {
  if (!existsSync(target))
    throw Error('请先用 npm run eval -- import --file 审阅包/index.html 导入私有题册。');
  const data = verify(read(target));
  const index = catalog(data);
  if (hash(index) !== hash(read(new URL('./catalog.json', import.meta.url))))
    throw Error('题目或校准分组不符。');
  return {
    ...data,
    cases: data.cases.map((q, i) => ({
      ...q,
      group: index.cases[i].group,
      fold: index.cases[i].fold,
      rules: q.rules.map((r) => ({ ...r, label: labels[r.method], check: checkText(r) })),
    })),
  };
}
export function select(data, ids = 'all', experiment) {
  const lab = experiment && data.labs[experiment];
  if (experiment && !['X1', 'X2', 'X3', 'all'].includes(experiment)) throw Error('实验名无效。');
  const chosen = ids === 'all' ? (lab?.ids ?? data.cases.map((q) => q.id)) : ids.split(',');
  const cards = data.cases.filter((q) => chosen.includes(q.id) && (!lab || q.lab === experiment));
  if (!cards.length || cards.length !== chosen.length) throw Error('题号无效、重复或不属于本实验。');
  return cards;
}
