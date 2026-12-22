import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, statfs, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { writeEpub } from './fixtures/epub.js';
import { prepareReaderSpreads } from './fixtures/reader-spreads.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const temporary = tmpdir();
const captureWriting = process.argv.includes('--writing-screens');
const captureEditor = process.argv.includes('--companion-screens');
const fullTrace = process.argv.includes('--full-trace');
const ragLoad = process.argv.includes('--rag-load');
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
    'scripts/fixtures/reader-spreads.js',
    'scripts/fixtures/companion-window.js',
    ...(ragLoad
      ? ['scripts/fixtures/rag-electron-window.js', 'scripts/fixtures/rag-electron-service.js']
      : []),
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
  const trail = [
    '风吹过树梢。我们停在小桥上，听脚下的溪水叮叮咚咚，像有人在石头底下一颗一颗数着玻璃珠。',
    '这条路是护林员每天巡山时走出来的。下过雨，鞋印一枚接着一枚，到了山腰的岔路口才忽然散开。',
    '他把捡来的松果摆在桥栏上，最大的放在头一个。去年有只松鼠学会了在这儿等他。',
    '山口起了雾，溪边一排白杨只剩下细细的树干。我举起相机，正好有一片叶子落到镜头前。',
    '同行的小朋友问，松鼠要是找不到回家的路怎么办？护林员指指头顶。树枝交叠的地方，几条蓬松的尾巴正一闪一闪地往前走。',
    '午后，雾散了。太阳把溪底的鹅卵石晒得透亮，浅水里忽然多了许多鱼，静静地悬着，只有影子在游。',
    '我们坐在背风的石头上分吃一个苹果。护林员掏出一册小本子，扉页上写着每棵老树的名字。',
    '再往前，每过一道弯，都有一块旧木牌。我们沿着木牌走，替他把沿路见到的树一一记下。',
    ...Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 棵，树干上有一道细细的刻痕。`),
  ];
  await writeEpub(join(root, 'fixture.epub'), {
    'OPS/cover.jpg': await readFile(join(project, 'src/renderer/assets/reading-hero.jpg')),
    'OPS/b.xhtml': `<html><body><p>${trail.join('</p><p>')}</p><h2>黄昏</h2><p>云雀归巢。</p>
      <pre><code>def choose():<br/>    if ok:<br/>        return 1<br/>${'a'.repeat(180)}
${'    call()\n'.repeat(48)}</code></pre></body></html>`,
  });
  if (!ragLoad) await prepareReaderSpreads(root, project);
  const client = ragLoad && (await import('./fixtures/rag-electron-client.js'));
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
      timeout: ragLoad ? 90000 : 45000,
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
        ...(ragLoad && { READING_CHECK_RAG_LOAD: '1' }),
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
  const completion = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => (signal ? reject(new Error('Electron ' + signal)) : resolve(code)));
  });
  if (ragLoad) {
    const [electronRun, load] = await Promise.allSettled([completion, client.runRagLoad(root, child)]);
    if (load.status === 'rejected') throw load.reason;
    if (electronRun.status === 'rejected') throw electronRun.reason;
    assert.equal(electronRun.value, 0);
    assert.match(output, /ELECTRON_RAG_OK/);
    console.log('RAG_ELECTRON_RESULT', JSON.stringify(load.value));
  } else {
    assert.equal(await completion, 0);
    assert.match(output, /ELECTRON_SMOKE_OK/);
  }
  if (captureWriting) {
    const out = await mkdtemp(join(temporary, 'writing-screens-'));
    for (const name of [
      'book-preview.png',
      'web-preview.png',
      'pdf-preview.png',
      'writing-home.png',
      'writing-preview.png',
      'writing-discussion.png',
    ])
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
