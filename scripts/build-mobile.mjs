import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const folder = fileURLToPath(new URL('../src/renderer/', import.meta.url));
const read = (name) => readFile(join(folder, name), 'utf8');
const dest = process.argv[2];
if (!dest) throw Error('请指定移动资源输出目录。');
const options = { absWorkingDir: folder, bundle: true, write: false, target: 'ios17', minify: true };
const result = await build({ ...options, entryPoints: ['mobile/index.js'], format: 'iife' });
const styles = [
  'styles',
  'discussion-quality',
  'quality-dialog',
  'writing/workspace',
  'icons',
  'shelf-design',
  'panels-design',
  'spread',
  'vault/workspace',
  'mobile/writing',
  'mobile/vault',
  'mobile/paper',
  'highlights/workspace',
];
const stock = await read('../../ios/ReadingAssistant/BookPaper/stock.css');
const sheet = await build({
  ...options,
  loader: { '.svg': 'dataurl' },
  stdin: {
    contents: styles.map((name) => '@import "./' + name + '.css";').join('\n'),
    loader: 'css',
    resolveDir: folder,
  },
});
const templates = (await read('index.html')).match(
  /<template id="(?:discussion-size|quality-controls)">[\s\S]*?<\/template>/gu,
);
if (templates?.length !== 2) throw Error('缺少讨论界面模板。');
// One self-contained document, no file-origin module loading or remote code.
const script = result.outputFiles[0].text.replace(/<\/script/giu, '<\\/script');
const hash = createHash('sha256').update(script).digest('base64');
const html = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: book-paper://texture; font-src book-paper://font; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'">
<style>${sheet.outputFiles[0].text}
${stock}
#mobile-root{width:100%;height:100%;overflow:hidden}html{-webkit-text-size-adjust:100%}
#notice{position:fixed;z-index:99999;bottom:12px;left:50%;transform:translateX(-50%);background:#213b31;color:white;border-radius:12px;padding:10px 18px;width:max-content;max-width:92%;pointer-events:none}
</style></head><body><div id="mobile-root"></div><div id="notice" role="status" hidden></div>
${templates.join('\n')}<script>${script}</script></body></html>`;
await mkdir(dest, { recursive: true });
await writeFile(join(dest, 'workspace.html'), html);
