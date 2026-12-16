import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { z } from 'zod';
import { buildRoster, isCompanionSoul } from './companion-registry.ts';

export const promptRoot = fileURLToPath(new URL('../../../../prompts/', import.meta.url));

const id = z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/);
// 保持清单现有字段顺序，让 --update 的差异只包含本次修改。
const entrySchema = z.strictObject({
  id,
  file: z.string(),
  version: z.int().positive(),
  role: z.enum(['system', 'user', 'fragment', 'tool']),
  variables: z.array(z.string().regex(/^[a-z][a-zA-Z0-9_]*$/)),
  extends: id.optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  contract: z.string().trim().min(1),
  evaluations: z
    .array(z.string().regex(/^(?:tests|ios\/Tests|scripts\/fixtures)\/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/))
    .min(1),
  purpose: z.string().trim().min(1),
  platforms: z.array(z.enum(['desktop', 'ios'])).min(1),
});
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  chapterPromptRevision: z.int().positive(),
  prompts: z.array(entrySchema).min(1),
});
type Entry = z.infer<typeof entrySchema>;
export type PromptMetadata = Pick<Entry, 'id' | 'version' | 'sha256'>;

const placeholder = /\{\{([a-z][a-zA-Z0-9_]*)\}\}/g;
function checkVariables(id: string, expected: string[], received: string[]) {
  if (received.length !== expected.length || expected.some((key) => !received.includes(key))) {
    throw new Error(`提示词 ${id} 变量不匹配，要求 [${expected}]，收到 [${received}]。`);
  }
}

/** SHA-256 覆盖展开父模板后的完整正文，换行统一为 LF，忽略文件末尾一个换行。 */
export function loadPromptCatalog(root = promptRoot, update = false) {
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')));
  const entries = new Map<string, Entry>();
  for (const entry of manifest.prompts) {
    if (entries.has(entry.id)) throw new Error(`重复的提示词 ID：${entry.id}`);
    const soul = isCompanionSoul(entry.id);
    const file = entry.id.replace('.', '/') + (soul ? '/SOUL.md' : '.md');
    if (entry.file !== file) throw new Error(`提示词文件路径无效：${entry.id}`);
    if (soul && (entry.role !== 'fragment' || entry.variables.length || entry.extends))
      throw new Error(`伙伴人格必须是独立的无变量片段：${entry.id}`);
    if (entry.extends && isCompanionSoul(entry.extends))
      throw new Error(`提示词不能继承伙伴人格：${entry.id}`);
    if (entry.platforms.includes('ios') !== entry.id.startsWith('portable.')) {
      throw new Error(`提示词平台与打包目录不一致：${entry.id}`);
    }
    if (entry.id.startsWith('portable.') && entry.extends) throw new Error('跨端提示词必须使用独立模板。');
    entries.set(entry.id, entry);
  }

  function lookup(id: string) {
    const entry = entries.get(id);
    if (!entry) throw new Error(`未注册的提示词：${id}`);
    return entry;
  }

  const templates = new Map<string, string>();
  const visiting = new Set<string>();
  let chapterChanged = false;
  function expand(entry: Entry): string {
    const cached = templates.get(entry.id);
    if (cached !== undefined) return cached;
    if (visiting.has(entry.id)) throw new Error(`提示词循环继承：${entry.id}`);
    visiting.add(entry.id);
    const body = readFileSync(join(root, entry.file), 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
    if (!body.trim()) throw new Error(`提示词正文为空：${entry.id}`);
    const parent = entry.extends ? lookup(entry.extends) : undefined;
    if (parent && parent.role !== entry.role) throw new Error(`提示词角色不一致：${entry.id}`);
    const text = parent ? expand(parent) + '\n' + body : body;
    if (text.replace(placeholder, '').includes('{{')) throw new Error(`提示词占位符无效：${entry.id}`);
    checkVariables(entry.id, entry.variables, [
      ...new Set(Array.from(text.matchAll(placeholder), (match) => match[1])),
    ]);
    const digest = createHash('sha256').update(text).digest('hex');
    if (entry.sha256 !== digest) {
      if (!update)
        throw new Error(
          `提示词 ${entry.id} 已变化，请核对正文并运行 node scripts/check-prompts.js --update。`,
        );
      const isNew = entry.version === 1 && entry.sha256 === '0'.repeat(64);
      entry.sha256 = digest;
      if (!isNew) entry.version += 1;
      if (entry.id.startsWith('chapter.')) chapterChanged = true;
    }
    visiting.delete(entry.id);
    templates.set(entry.id, text);
    return text;
  }

  for (const entry of entries.values()) expand(entry);
  if (chapterChanged) manifest.chapterPromptRevision += 1;

  // The chapter workflow combines multiple fixed fragments. Trace their shared revision
  // and a stable fingerprint without hashing any reader text or runtime arguments.
  const chapterTemplates = manifest.prompts
    .filter((entry) => entry.id.startsWith('chapter.'))
    .map((entry) => [entry.id, entry.version, entry.sha256])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const chapterHash = createHash('sha256').update(JSON.stringify(chapterTemplates)).digest('hex');

  function prompt(id: string, vars: Record<string, string> = {}): string {
    const entry = lookup(id);
    checkVariables(id, entry.variables, Object.keys(vars));
    // 仅处理原模板中的占位符。变量值可以包含花括号、美元符号和未受信任的原文。
    return expand(entry).replace(placeholder, (_, key: string) => {
      if (typeof vars[key] !== 'string') throw new Error(`提示词 ${id} 要求字符串变量 ${key}。`);
      return vars[key];
    });
  }

  function promptMetadata(id: string): PromptMetadata {
    const { version, sha256 } = lookup(id);
    if (id === 'chapter.study') {
      return { id, version: manifest.chapterPromptRevision, sha256: chapterHash };
    }
    return { id, version, sha256 };
  }
  // Resolve versions after expanding and hashing, including during an explicit update.
  const roster = buildRoster(
    JSON.parse(readFileSync(join(root, 'companions/profiles.json'), 'utf8')),
    promptMetadata,
  );
  const registered = new Set(roster.map((profile) => profile.promptId));
  for (const id of entries.keys()) {
    if (isCompanionSoul(id) && !registered.has(id)) throw new Error(`人格未登记在伙伴名册中：${id}`);
  }
  return { manifest, prompt, promptMetadata, roster };
}
