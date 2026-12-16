import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, statfs, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import electron from 'electron';

const { values } = parseArgs({
  options: {
    application: { type: 'string' },
    live: { type: 'boolean' },
    output: { type: 'string' },
  },
});
const checkout = fileURLToPath(new URL('../', import.meta.url));
const source = values.application ? join(resolve(values.application), 'Contents/Resources/app') : checkout;
const brain = process.env.DEVBRAIN_RAG_PATH || join(homedir(), 'vaults/dev-brain-rag');
const config = values.live
  ? { ...parseEnv(await readFile(join(checkout, '.env'), 'utf8')), ...process.env }
  : {};
if (values.live) assert(config.DEEPSEEK_API_KEY && config.DEEPSEEK_MODEL, '缺少验收模型配置');
const root = await mkdtemp(join(tmpdir(), 'reading-vault-desktop-'));
const home = join(root, 'home');
const mirror = join(home, 'vaults/dev-brain');
const app = join(root, 'app');
const bin = join(root, 'bin');
const python = join(root, 'brain/.venv/bin/python');
const free = async () => {
  const s = await statfs(tmpdir(), { bigint: true });
  return Number(s.bavail * s.bsize);
};
const initial = await free();
let evidence;
try {
  for (const folder of [
    app,
    bin,
    mirror,
    dirname(python),
    join(root, 'tmp'),
    join(home, 'Library/Mobile Documents/com~apple~CloudDocs'),
  ])
    await mkdir(folder, { recursive: true });
  for (const name of ['src', 'prompts']) await cp(join(source, name), join(app, name), { recursive: true });
  await symlink(join(source, 'node_modules'), join(app, 'node_modules'), 'dir');
  await symlink(join(brain, 'brainrag'), join(root, 'brain/brainrag'), 'dir');
  await cp(join(checkout, 'scripts/fixtures/vault-desktop-window.mjs'), join(app, 'window.mjs'));
  const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  await writeFile(join(app, 'package.json'), JSON.stringify({ ...pkg, main: 'window.mjs' }));
  await writeFile(
    python,
    '#!/bin/sh\nexport PATH="$VAULT_CHECK_BIN:$PATH"\nexec "$VAULT_CHECK_PYTHON" "$@"\n',
    { mode: 0o700 },
  );
  // The only simulated dependency is the private GitHub identity and current main.
  await writeFile(
    join(bin, 'gh'),
    `#!/bin/sh
case "$*" in
  'api --hostname github.com repos/LionelHao/dev-brain') echo '{"private":true,"full_name":"LionelHao/dev-brain","default_branch":"main"}' ;;
  'api --hostname github.com repos/LionelHao/dev-brain/commits/main') printf '{"sha":"%s"}\\n' "$(cat "$VAULT_CHECK_ROOT/github-main")" ;;
  *) echo 'Unexpected GitHub operation' >&2; exit 65 ;;
esac
`,
    { mode: 0o700 },
  );
  const git = (...args) =>
    execFileSync('/usr/bin/git', ['-C', mirror, ...args], {
      env: {
        HOME: home,
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        LANG: 'en_US.UTF-8',
      },
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', '阅读验收');
  git('config', 'user.email', 'reader@example.invalid');
  git('remote', 'add', 'origin', 'https://github.com/LionelHao/dev-brain.git');
  await writeFile(join(mirror, 'README.md'), '# 测试镜像\n\n本目录记录灯具维护周期。\n');
  git('add', 'README.md');
  git('commit', '-qm', '初始化隔离镜像');
  const revision = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', revision);
  await writeFile(join(root, 'github-main'), revision);
  const child = spawn(
    electron,
    [
      '--disable-background-networking',
      '--disable-sync',
      '--disable-breakpad',
      '--no-first-run',
      '--user-data-dir=' + join(root, 'userData'),
      app,
    ],
    {
      cwd: app,
      timeout: 330000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        HOME: home,
        CFFIXED_USER_HOME: home,
        TMPDIR: join(root, 'tmp'),
        PATH: bin + ':/usr/bin:/bin',
        LANG: 'en_US.UTF-8',
        GH_CONFIG_DIR: join(home, 'gh'),
        GH_PROMPT_DISABLED: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        READING_LANGSMITH_MODE: 'off',
        VAULT_CHECK_ROOT: root,
        DEVBRAIN_MIRROR_PATH: mirror,
        DEVBRAIN_RAG_PATH: join(root, 'brain'),
        DEVBRAIN_REFRESH_INTERVAL_MS: '1200',
        VAULT_CHECK_BIN: bin,
        VAULT_CHECK_PYTHON: join(brain, '.venv/bin/python'),
        VAULT_CHECK_LIVE: values.live ? '1' : '0',
        DEEPSEEK_MODEL: config.DEEPSEEK_MODEL || 'fixture',
        DEEPSEEK_API_KEY: config.DEEPSEEK_API_KEY || 'fixture',
        DEEPSEEK_BASE_URL: config.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
      },
    },
  );
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0, '桌面验收未通过 ' + (signal || code));
  evidence = JSON.parse(await readFile(join(root, 'results.json'), 'utf8'));
  evidence.target = {
    source: values.application ? basename(values.application) : 'working tree',
    version: pkg.version,
    baseline: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim(),
  };
} finally {
  const before = await free();
  await rm(root, { recursive: true, force: true });
  assert(!existsSync(root));
  const cleanup = { temporaryRoot: root, initial, before, after: await free(), removed: true };
  console.log('隔离验收目录清理', cleanup);
  if (evidence) evidence.cleanup = cleanup;
}
if (values.output) await writeFile(resolve(values.output), JSON.stringify(evidence, null, 2) + '\n');
console.log('桌面问答通过', {
  mode: evidence.model.mode,
  calls: evidence.model.calls,
  turns: evidence.turns.length,
});
