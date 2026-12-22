import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeEpub } from '../scripts/fixtures/epub.js';
import { createLibrary } from '../src/main/library.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'reading-epub-code-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'demo.epub');
  await writeEpub(file, {
    'OPS/b.xhtml':
      '<html><body><p>📖 <code>行内</code></p>' +
      '<pre><code>if x &lt; 3:<br/>    <b>return</b>  x<br/><br/>else:\n\treturn 0<script>bad()</script></code></pre>' +
      '<pre>next()</pre><p>收尾</p></body></html>',
  });
  const library = createLibrary(root);
  const { item } = await library.addFile(file);
  return { root, library, id: item.id };
}

test('096 AC-1 EPUB 保留原书的代码分组、空行与缩进，字符位置不变', async (t) => {
  const { library, id } = await fixture(t);
  const { body } = await library.get(id);
  assert.ok(body.text.endsWith('📖 行内\n\nif x < 3:\n\nreturn x\n\nelse: return 0\n\nnext()\n\n收尾'));
  assert.deepEqual(
    body.blocks.slice(-6).map((b) => b.code),
    [
      undefined,
      { continued: false, gaps: [] },
      {
        continued: true,
        gaps: [
          { at: 0, space: '    ' },
          { at: 6, space: '  ' },
        ],
      },
      {
        continued: true,
        gaps: [
          { at: 0, space: '\n' },
          { at: 5, space: '\n\t' },
        ],
      },
      { continued: false, gaps: [] },
      undefined,
    ],
  );
});

test('096 AC-2 已入架快照按原件补排版，不动进度、正文和图片；坏原件保持可读', async (t) => {
  const { root, library, id } = await fixture(t);
  const bodyPath = library.bodyPath(id);
  const original = library.originalPath(id);
  const old = JSON.parse(await readFile(bodyPath, 'utf8'));
  for (const part of old.blocks) delete part.code;
  await writeFile(bodyPath, JSON.stringify(old));
  await library.saveLocation(id, { scroll: 8, progress: 40, textPosition: 18 });
  const before = (await library.list()).locations[id];
  const opened = await createLibrary(root).get(id);
  assert.deepEqual(opened.location, before);
  assert.equal(opened.body.text, old.text);
  assert.deepEqual(opened.body.images, old.images);
  assert.equal(opened.body.blocks.filter((b) => b.code).length, 4);
  assert.deepEqual(JSON.parse(await readFile(bodyPath, 'utf8')), opened.body);
  const different = { ...old, text: old.text.replace('收尾', '另文') };
  await writeFile(bodyPath, JSON.stringify(different));
  assert.deepEqual((await createLibrary(root).get(id)).body, different);
  await writeFile(bodyPath, JSON.stringify(old));
  await writeFile(original, 'damaged');
  assert.deepEqual((await createLibrary(root).get(id)).body, old);
  assert.deepEqual(JSON.parse(await readFile(bodyPath, 'utf8')), old);
});
