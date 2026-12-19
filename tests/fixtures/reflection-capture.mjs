// Run with node tests/fixtures/reflection-capture.mjs [new-output-directory].
// Stage only the UI, its Markdown dependency and a synthetic browser API.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const project = fileURLToPath(new URL('../../', import.meta.url));
const out = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), 'reflection-images-'));
if (process.argv[2]) await mkdir(out, { mode: 0o700 });
const root = await realpath(await mkdtemp(join(tmpdir(), 'reflection-fixture-')));
try {
  const home = join(root, 'home'),
    temp = join(root, 'temp');
  await mkdir(home);
  await mkdir(temp);
  console.log('合成窗口临时目录', root);
  async function stage(source) {
    await mkdir(dirname(join(root, source)), { recursive: true });
    await cp(join(project, source), join(root, source), { force: false, errorOnExist: true });
  }
  for (const path of [
    'src/shared/citations.js',
    'node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs',
    'tests/fixtures/reflection-window.cjs',
    'tests/fixtures/reflection-scene.js',
  ])
    await stage(path);
  for (const name of [
    'styles.css',
    'spread.css',
    'pdf-spread.css',
    'assets',
    'icons.css',
    'shelf-design.css',
    'panels-design.css',
    'discussion-excerpt.css',
    'discussion-excerpt.js',
    'companion-editor.css',
    'reflection.css',
    'trace-dashboard.css',
    'reflection-fields.js',
    'reflection-panel.js',
    'reflection-records.js',
    'research-panel.js',
    'reflection-viewpoints.js',
    'companion-messages.js',
    'companion-picker.js',
    'discussion-markdown.js',
    'discussion-panel.js',
    'discussion-layout.js',
    'discussion-quality.js',
    'discussion-quality.css',
    'quality-dialog.js',
    'quality-dialog.css',
    'lookup-status.js',
  ])
    await stage('src/renderer/' + name);
  const shell = 'src/renderer/index.html';
  const markup = await readFile(join(project, shell), 'utf8');
  const scene = markup
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, '')
    .replace(
      '</body>',
      '<script type="module" src="../../tests/fixtures/reflection-scene.js"></script></body>',
    );
  assert.equal(scene.match(/<script\b/giu)?.length, 1);
  await writeFile(join(root, shell), scene, { flag: 'wx' });
  const command = spawn(
    electron,
    [
      '--disable-background-networking',
      '--disable-component-update',
      '--no-first-run',
      '--disable-sync',
      '--no-error-dialogs',
      '--disable-breakpad',
      '--disable-gpu',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--user-data-dir=' + join(root, 'userData'),
      join(root, 'tests/fixtures/reflection-window.cjs'),
    ],
    {
      stdio: ['ignore', 'inherit', 'inherit'],
      cwd: root,
      timeout: 45000,
      killSignal: 'SIGKILL',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        CFFIXED_USER_HOME: home,
        TMPDIR: temp,
        TEMP: temp,
        TMP: temp,
        LANG: 'en_US.UTF-8',
        ...(process.platform === 'linux' && {
          DISPLAY: process.env.DISPLAY,
          WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
        }),
        REFLECTION_FIXTURE: root,
        REFLECTION_OUTPUT: out,
      },
    },
  );
  const result = await new Promise((accept, reject) => {
    command.once('error', reject);
    command.once('close', accept);
  });
  assert.equal(result, 0);
  const captures = [
    'compose',
    'consent',
    'review',
    'directions',
    'question',
    'narrow',
    'deletion',
    'viewpoints',
    'viewpoints-narrow',
  ];
  for (const name of captures) {
    const file = await readFile(join(out, name + '.png'));
    assert.equal(file.readUInt32BE(0), 0x89504e47);
  }
  console.log('已核对 ' + captures.length + ' 张合成截图', out);
} finally {
  await rm(root, { recursive: true, force: true });
}
