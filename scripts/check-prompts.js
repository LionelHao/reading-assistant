import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadPromptCatalog, promptRoot } from '../src/main/ai/prompts/catalog.ts';

const flags = process.argv.slice(2);
if (flags.length && flags.join(' ') !== '--update')
  throw new Error('用法：node scripts/check-prompts.js [--update]');
const update = flags.includes('--update');
const { manifest } = loadPromptCatalog(promptRoot, update);
for (const path of new Set(manifest.prompts.flatMap((entry) => entry.evaluations))) {
  if (!statSync(join(promptRoot, '..', path), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`提示词关联的评测文件不存在：${path}`);
  }
}
const files = new Set(manifest.prompts.map((entry) => entry.file));
for (const file of readdirSync(promptRoot, { recursive: true })) {
  if (file.endsWith('.md') && file !== 'README.md' && !files.has(file))
    throw new Error(`未注册的提示词文件：${file}`);
}
if (update) writeFileSync(join(promptRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`已校验 ${files.size} 条提示词，章节缓存版本 ${manifest.chapterPromptRevision}。`);
