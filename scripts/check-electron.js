import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, statfs, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { writeEpub } from './fixtures/epub.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const temporary = tmpdir();
const captureWriting = process.argv.includes('--writing-screens');
const captureEditor = process.argv.includes('--companion-screens');
const fullTrace = process.argv.includes('--full-trace');
async function freeBytes() {
  const { bavail, bsize } = await statfs(temporary, { bigint: true });
  return Number(bavail * bsize);
}

const initial = await freeBytes();
const root = await mkdtemp(join(temporary, 'reading-electron-check-'));
console.log('Electron 临时目录', root);
try {
  // The production entry loads ../../.env relative to itself. Stage only the application
  // and prompts so it cannot accidentally load credentials from the developer checkout.
  const home = join(root, 'home');
  const temp = join(root, 'tmp');
  const app = join(root, 'app');
  await mkdir(app);
  await mkdir(temp);
  await mkdir(join(home, 'Library/Mobile Documents/com~apple~CloudDocs'), { recursive: true });
  for (const name of [
    'src',
    'prompts',
    'scripts/check-electron-main.js',
    'scripts/fixtures/quality-window.js',
    'scripts/fixtures/writing-window.js',
    'scripts/fixtures/companion-window.js',
  ]) {
    await cp(join(project, name), join(app, name), { recursive: true });
  }
  await symlink(join(project, 'node_modules'), join(app, 'node_modules'), 'junction');
  // Verify the real .env loader with disposable credentials, never the checkout's .env.
  if (fullTrace)
    await writeFile(
      join(app, '.env'),
      'READING_LANGSMITH_MODE=full\nLANGSMITH_API_KEY=synthetic-electron-trace-key\nLANGSMITH_AGENT_ID=reading-assistant\nLANGSMITH_AGENT_ENVIRONMENT=local\n',
      { mode: 0o600 },
    );
  const pkg = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'));
  await writeFile(
    join(app, 'package.json'),
    JSON.stringify({ ...pkg, main: 'scripts/check-electron-main.js' }),
  );
  await writeFile(join(root, 'fixture.txt'), '晨光透过树叶。\n\n不可传给模型的相邻段落。');
  await writeEpub(join(root, 'fixture.epub'), {
    'OPS/b.xhtml': `<html><body>${'<p>风吹过树梢。</p>'.repeat(40)}<h2>黄昏</h2><p>云雀归巢。</p></body></html>`,
  });
  const child = spawn(
    electron,
    [
      '--disable-background-networking',
      '--disable-component-update',
      '--no-first-run',
      '--disable-sync',
      '--disable-breakpad',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--user-data-dir=' + join(root, 'userData'),
      app,
    ],
    {
      cwd: app,
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 45000,
      killSignal: 'SIGKILL',
      env: {
        HOME: home,
        CFFIXED_USER_HOME: home,
        TMPDIR: temp,
        TEMP: temp,
        TMP: temp,
        PATH: '/usr/bin:/bin',
        LANG: 'en_US.UTF-8',
        ...(process.platform === 'linux' && {
          DISPLAY: process.env.DISPLAY,
          WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
        }),
        READING_CHECK_ROOT: root,
        ...(captureWriting && { READING_CHECK_WRITING: '1' }),
        ...(captureEditor && { READING_CHECK_COMPANIONS: '1' }),
        READING_ENTRY: pkg.main,
        DEVBRAIN_RAG_ENABLED: '0',
        READING_CHECK_TRACE: fullTrace ? 'full' : 'off',
        DEEPSEEK_BASE_URL: 'https://model.invalid/v1',
        DEEPSEEK_API_KEY: 'local-fixture-only',
        DEEPSEEK_SEARCH_API_KEY: 'fixture-search-only',
        DEEPSEEK_MODEL: 'offline-test',
      },
    },
  );
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (data) => {
    output += data;
    process.stdout.write(data);
  });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => (signal ? reject(new Error('Electron ' + signal)) : resolve(code)));
  });
  assert.equal(code, 0);
  assert.match(output, /ELECTRON_SMOKE_OK/);
  if (captureWriting) {
    const out = await mkdtemp(join(temporary, 'writing-screens-'));
    for (const name of ['writing-home.png', 'writing-preview.png', 'writing-discussion.png'])
      await cp(join(root, name), join(out, name));
    console.log('写作验收画面', out);
  }
  if (captureEditor) {
    await mkdir(join(project, '.companion-reports'), { recursive: true });
    const out = await mkdtemp(join(project, '.companion-reports', 'editor-'));
    for (const name of ['editor.png', 'preview.png', 'compact.png'])
      await cp(join(root, name), join(out, name));
    console.log('阅读伙伴验收画面', out);
  }
} finally {
  const before = await freeBytes();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
  assert(!existsSync(root));
  const after = await freeBytes();
  console.log('Electron 临时目录已删除', { initial, before, after, deltaBytes: after - before });
}
