// Run on the owner's Mac with --live only for the authorized questions. The ordinary run is free.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, statfs, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import electron from 'electron';

const { values } = parseArgs({
  options: {
    application: { type: 'string' },
    live: { type: 'boolean' },
    output: { type: 'string' },
    'projects-only': { type: 'boolean' },
    'only-empty': { type: 'boolean' },
    budget: { type: 'string', default: '12' },
  },
});
assert(!(values['only-empty'] && (values.live || values['projects-only'])), '无命中用例仅执行免费模拟规划');
const budget = Number(values.budget);
assert(Number.isInteger(budget) && budget > 0 && budget <= 12);
const checkout = fileURLToPath(new URL('../', import.meta.url));
const beforeDir = join(homedir(), 'Library/Application Support/阅读助理');
const original = JSON.parse(
  await readFile(join(beforeDir, 'discussions/423ddb7b-4f31-4311-8458-227d50001ac5.json'), 'utf8'),
);
const question = '看下资料库里有没有接近这段话的面试题，有的话把完整的题目和答案给我';
assert(original.turns.some((t) => t.question === question));
assert.match(original.document, /^[0-9a-f]{64}$/u);
const root = await mkdtemp(join(tmpdir(), 'reading-selection-lookup-'));
const home = join(root, 'home'),
  data = join(root, 'userData'),
  bin = join(root, 'bin');
const mirror = process.env.DEVBRAIN_MIRROR_PATH || join(homedir(), 'vaults/dev-brain');
const brain = process.env.DEVBRAIN_RAG_PATH || join(homedir(), 'vaults/dev-brain-rag');
const config = values.live
  ? { ...parseEnv(await readFile(join(checkout, '.env'), 'utf8')), ...process.env }
  : {};
if (values.live) assert(config.DEEPSEEK_API_KEY && config.DEEPSEEK_MODEL);
const free = async () => {
  const s = await statfs(tmpdir(), { bigint: true });
  return Number(s.bavail * s.bsize);
};
const initial = await free();
let report;
try {
  for (const dir of [
    bin,
    join(data, 'indexes'),
    join(data, 'library/documents'),
    join(root, 'tmp'),
    join(home, 'Library/Mobile Documents/com~apple~CloudDocs'),
  ])
    await mkdir(dir, { recursive: true });
  const clone = (src, dst) => execFileSync('/bin/cp', ['-cR', src, dst]);
  const prodIndexes = join(beforeDir, 'indexes');
  for (const name of ['dev-brain.sqlite3', 'shelf.sqlite3']) {
    execFileSync('/usr/bin/sqlite3', [
      '-readonly',
      join(prodIndexes, name),
      '.backup ' + join(data, 'indexes', name),
    ]);
  }
  const prefs = 'dev-brain-preferences.json';
  if (existsSync(join(prodIndexes, prefs)))
    await copyFile(join(prodIndexes, prefs), join(data, 'indexes', prefs));
  // Limit shelf material to the authorized book. The vault database is a complete snapshot.
  clone(
    join(beforeDir, 'library/documents', original.document),
    join(data, 'library/documents', original.document),
  );
  await writeFile(
    join(root, 'selection.json'),
    JSON.stringify({
      document: original.document,
      page: original.anchor.page,
      text: original.anchor.text,
      start: original.anchor.start,
      end: original.anchor.end,
      question,
    }),
    { mode: 0o600 },
  );
  await writeFile(
    join(bin, 'gh'),
    `#!/bin/sh
case "$*" in
  'api --hostname github.com repos/LionelHao/dev-brain'|'api --hostname github.com repos/LionelHao/dev-brain/commits/main')
    export HOME="$READING_LOOKUP_HOST_HOME"
    export GH_CONFIG_DIR="$HOME/.config/gh"
    exec /opt/homebrew/bin/gh "$@" ;;
  *) exit 65 ;;
esac
`,
    { mode: 0o700 },
  );
  let appDir, binary, argv;
  if (values.application) {
    const bundle = join(root, '阅读助理.app');
    clone(resolve(values.application), bundle);
    appDir = join(bundle, 'Contents/Resources/app');
    binary = join(bundle, 'Contents/MacOS/阅读助理');
    argv = [];
  } else {
    appDir = join(root, 'app');
    await mkdir(appDir);
    for (const name of ['src', 'prompts', 'scripts', 'node_modules'])
      await symlink(join(checkout, name), join(appDir, name), 'dir');
    await copyFile(join(checkout, 'package.json'), join(appDir, 'package.json'));
    binary = electron;
    argv = [appDir];
  }
  await copyFile(join(checkout, 'scripts/fixtures/selection-lookup-window.mjs'), join(appDir, 'window.mjs'));
  const pkg = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'));
  await writeFile(join(appDir, 'package.json'), JSON.stringify({ ...pkg, main: 'window.mjs' }));
  if (values.application)
    execFileSync('/usr/bin/codesign', [
      '--force',
      '--sign',
      '-',
      '--preserve-metadata=identifier,entitlements',
      join(root, '阅读助理.app'),
    ]);
  const child = spawn(
    binary,
    [
      '--disable-background-networking',
      '--disable-sync',
      '--disable-breakpad',
      '--no-first-run',
      '--user-data-dir=' + data,
      ...argv,
    ],
    {
      cwd: appDir,
      timeout: 420000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        HOME: home,
        CFFIXED_USER_HOME: home,
        TMPDIR: join(root, 'tmp'),
        PATH: bin + ':/usr/bin:/bin',
        LANG: 'en_US.UTF-8',
        GH_PROMPT_DISABLED: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        READING_LANGSMITH_MODE: 'off',
        READING_LOOKUP_ROOT: root,
        READING_LOOKUP_APP: appDir,
        READING_LOOKUP_HOST_HOME: homedir(),
        DEVBRAIN_MIRROR_PATH: mirror,
        DEVBRAIN_RAG_PATH: brain,
        READING_LOOKUP_BUDGET: String(budget),
        READING_LOOKUP_PROJECTS_ONLY: values['projects-only'] ? '1' : '0',
        READING_LOOKUP_ONLY_EMPTY: values['only-empty'] ? '1' : '0',
        READING_LOOKUP_LIVE: values.live ? '1' : '0',
        DEEPSEEK_MODEL: config.DEEPSEEK_MODEL || 'fixture',
        DEEPSEEK_API_KEY: config.DEEPSEEK_API_KEY || 'fixture',
        DEEPSEEK_BASE_URL: config.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
      },
    },
  );
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0, 'Mac 验收未通过 ' + (signal || code));
  report = JSON.parse(await readFile(join(root, 'result.json'), 'utf8'));
  report.target = {
    source: values.application ? basename(values.application) : 'working tree',
    version: pkg.version,
    ...(values.application && {
      build: execFileSync(
        '/usr/bin/plutil',
        ['-extract', 'CFBundleVersion', 'raw', join(resolve(values.application), 'Contents/Info.plist')],
        { encoding: 'utf8' },
      ).trim(),
    }),
    binary: values.application
      ? 'Contents/MacOS/阅读助理 (isolated ad-hoc-signed copy of candidate)'
      : 'development Electron',
    entry: 'window.mjs loads unmodified src/main/index.js',
    ...(values['only-empty']
      ? {}
      : {
          linkCheck:
            'Clicked rendered citation, captured the URL passed to the system browser and read the selected lines at that Git commit locally.',
        }),
  };
} finally {
  const before = await free();
  await rm(root, { recursive: true, force: true });
  assert(!existsSync(root));
  const cleanup = { initial, before, after: await free(), removed: true };
  console.log('测试副本及隔离数据已清理', cleanup);
  if (report) report.cleanup = cleanup;
}
if (values.output) await writeFile(resolve(values.output), JSON.stringify(report, null, 2) + '\n');
