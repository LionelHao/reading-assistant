import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { renderQuestionPages } from './generate.js';
import { checkNotes } from './verify.js';

// Reusing the address preserves file: storage. A changed, unrelated or linked file is never a refresh target.
function stamp(name, html) {
  const hash = createHash('sha256').update(html).digest('hex');
  return html + '\n<!-- eval:questions ' + name + ' ' + hash + ' -->\n';
}

function prepare(directory, name, html) {
  const file = join(directory, name);
  const content = stamp(name, html);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { file, content, create: true };
  if (stat.isFile() && stat.nlink === 1) {
    const previous = readFileSync(file, 'utf8');
    if (previous === content) return null;
    const start = previous.lastIndexOf('\n<!-- eval:questions ');
    if (start !== -1 && stamp(name, previous.slice(0, start)) === previous) return { file, content };
  }
  throw Error('已保留无法确认来源或经过改动的文件 ' + name + '，请用 --out 选择其他目录。');
}

function main() {
  const { values } = parseArgs({
    options: { out: { type: 'string' }, 'check-notes': { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log(
      'npm run eval:questions [-- --out 题册目录]  离线生成开发卷和预留卷，默认写入 .companion-reports/questions。',
    );
    console.log(
      'npm run eval:questions -- --check-notes review-notes.json  仅核对交接单，不生成或改写文件。',
    );
    return;
  }
  if (values['check-notes'] !== undefined) {
    if (values.out !== undefined) throw Error('校验交接单时无需指定输出目录。');
    const { name, count, questions, removals } = checkNotes(values['check-notes']);
    console.log(
      '%s交接单与当前题库匹配，共 %d 条意见，涉及 %d 题，含 %d 条删除建议。未改题。',
      name,
      count,
      questions,
      removals,
    );
    return;
  }
  if (values.out !== undefined && !values.out.trim()) throw Error('请提供有效的题册目录。');
  const directory = resolve(values.out ?? '.companion-reports/questions');
  const pages = renderQuestionPages();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw Error('题册目录不能使用符号链接。');
  const pending = Object.entries(pages).map(([name, html]) => prepare(directory, name, html));
  for (const entry of pending.filter(Boolean)) {
    const target = entry.create ? entry.file : entry.file + '.' + randomUUID() + '.tmp';
    writeFileSync(target, entry.content, { mode: 0o600, flag: 'wx' });
    if (!entry.create) renameSync(target, entry.file);
  }
  console.log('040 综合卷审阅入口 · 仅生成本机题册，未运行评测。');
  console.log(pathToFileURL(realpathSync(join(directory, 'index.html'))).href);
}

try {
  main();
} catch (error) {
  console.error('审题命令未完成。' + error.message);
  process.exitCode = 1;
}
