import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { childEnvironment } from './child-environment.ts';

const repo = 'LionelHao/dev-brain';
const root = 'repos/' + repo;
const oid = z.string().regex(/^[0-9a-f]{40}$/);
const identity = z.object({
  full_name: z.literal(repo),
  private: z.literal(true),
  default_branch: z.literal('main'),
});
const head = z.object({ object: z.object({ sha: oid }) });
const listing = z.object({
  truncated: z.literal(false),
  tree: z.array(
    z.object({
      type: z.string(),
      mode: z.string(),
      path: z.string(),
      sha: oid,
      size: z.number().int().nonnegative().optional(),
    }),
  ),
});
const blob = z.object({ sha: oid, encoding: z.literal('base64'), content: z.string() });
type Entry = { path: string; oid: string; size: number };
type File = { path: string; oid: string; raw: string };
type Snapshot = { sha: string; files: File[]; paths: string[]; otherCount: number };
type SourceOptions = {
  api: (args: string[]) => Promise<unknown>;
  mirror?: string;
  withdrawnPaths: (paths: string[]) => string[];
  removed: (session: string) => Promise<boolean>;
  checkText: (text: string) => void;
};
const maxFile = 2 * 1024 * 1024;
const maxTotal = 48 * 1024 * 1024;
const regular = (mode: string) => mode === '100644' || mode === '100755';
const markdown = (path: string) => /\.md$/iu.test(path);
const safePath = (path: string) =>
  path.split('/').every((p) => p && !p.startsWith('.') && !/[\\\p{Cc}]/u.test(p));

function git(mirror: string, args: string[], input = ''): Promise<Buffer> {
  // Never consult the checkout, replacement refs, smudge filters or a network transport.
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/git',
      ['--no-replace-objects', '-C', mirror, ...args],
      {
        encoding: 'buffer',
        maxBuffer: maxTotal + 4 * 1024 * 1024,
        timeout: 15000,
        env: {
          ...childEnvironment({ HOME: homedir(), PATH: '/usr/bin:/bin' }),
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOW_PROTOCOL: '',
          GIT_OPTIONAL_LOCKS: '0',
        },
      },
      (error, stdout) => (error ? reject(new Error('无法读取本机知识库镜像。')) : resolve(stdout)),
    );
    child.stdin?.on('error', () => reject(new Error('无法读取知识库文件。')));
    child.stdin?.end(input);
  });
}

function decode(entry: Entry, bytes: Buffer): File | null {
  const hash = createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');
  if (bytes.length !== entry.size || hash !== entry.oid) throw new Error('无法核实知识库原件。');
  const raw = bytes.toString('utf8');
  if (raw.includes('\0') || !Buffer.from(raw).equals(bytes)) return null;
  return { path: entry.path, oid: entry.oid, raw };
}

function filesToRead(entries: Entry[]) {
  const files = entries.filter((e) => markdown(e.path) && e.size <= maxFile);
  if (files.reduce((sum, e) => sum + e.size, 0) > maxTotal || files.length > 5000)
    throw new Error('当前知识库超过桌面浏览容量。');
  return files;
}

async function local(mirror: string): Promise<Snapshot> {
  const origin = (await git(mirror, ['remote', 'get-url', 'origin'])).toString().trim();
  if (origin !== 'https://github.com/' + repo + '.git') throw new Error('本机镜像来源不符。');
  const sha = oid.parse(
    (await git(mirror, ['rev-parse', '--verify', 'refs/heads/main^{commit}'])).toString().trim(),
  );
  const tree = await git(mirror, ['ls-tree', '-rzl', sha]);
  const entries: Entry[] = [];
  let otherCount = 0;
  for (const line of tree.toString().split('\0')) {
    const match = /^(100644|100755) blob ([a-f0-9]{40}) +(\d+)\t(.+)$/u.exec(line);
    if (match && !markdown(match[4])) otherCount++;
    if (match && safePath(match[4])) entries.push({ path: match[4], oid: match[2], size: Number(match[3]) });
  }
  const wanted = filesToRead(entries);
  const data = await git(mirror, ['cat-file', '--batch'], wanted.map((e) => e.oid + '\n').join(''));
  let offset = 0;
  const files = wanted.map((entry) => {
    const header = data.indexOf(10, offset);
    if (header < 0 || data.toString('ascii', offset, header) !== entry.oid + ' blob ' + entry.size)
      throw new Error('文件版本不符。');
    offset = header + entry.size + 2;
    return decode(entry, data.subarray(header + 1, offset - 1));
  });
  return { files: files.filter((f) => f !== null), sha, paths: entries.map((e) => e.path), otherCount };
}

// A newer main may have deleted notes. Use its entire tree and reuse only byte-identical blobs.
async function reconcile(api: SourceOptions['api'], base: Snapshot, sha: string): Promise<Snapshot> {
  if (sha === base.sha) return base;
  const { tree } = listing.parse(await api([root + '/git/trees/' + sha + '?recursive=1']));
  const entries = tree.flatMap((e) =>
    e.type === 'blob' && regular(e.mode) && safePath(e.path) && e.size !== undefined
      ? [{ path: e.path, oid: e.sha, size: e.size }]
      : [],
  );
  const cache = new Map<string, string | null>(base.files.map((f) => [f.oid, f.raw]));
  const wanted = filesToRead(entries);
  const missing = wanted.filter((e) => !cache.has(e.oid));
  if (missing.length > 48) throw new Error('请等待本机镜像完成同步。');
  for (let i = 0; i < missing.length; i += 4) {
    await Promise.all(
      missing.slice(i, i + 4).map(async (e) => {
        const item = blob.parse(await api([root + '/git/blobs/' + e.oid]));
        if (item.sha !== e.oid) throw new Error('原件版本不符。');
        cache.set(e.oid, decode(e, Buffer.from(item.content, 'base64'))?.raw ?? null);
      }),
    );
  }
  return {
    sha,
    paths: entries.map((e) => e.path),
    otherCount: tree.filter((e) => e.type === 'blob' && regular(e.mode) && !markdown(e.path)).length,
    files: wanted.flatMap(({ oid, path }) => {
      const raw = cache.get(oid);
      if (raw === undefined) throw new Error('无法读取完整目录。');
      return raw === null ? [] : [{ oid, path, raw }];
    }),
  };
}

export function createVaultSource({
  api,
  mirror = process.env.DEVBRAIN_MIRROR_PATH || join(homedir(), 'vaults', 'dev-brain'),
  removed,
  withdrawnPaths,
  checkText,
}: SourceOptions) {
  async function remote() {
    const [metadata, ref] = await Promise.allSettled([api([root]), api([root + '/git/ref/heads/main'])]);
    if (metadata.status === 'fulfilled' && !identity.safeParse(metadata.value).success) return null;
    if (metadata.status === 'rejected' || ref.status === 'rejected') throw new Error('无法核对远端版本。');
    return head.parse(ref.value).object.sha;
  }
  return async function read() {
    const [source, revision] = await Promise.allSettled([local(mirror), remote()]);
    if (source.status === 'rejected')
      throw new Error('无法核对本机 dev-brain 镜像。请检查只读镜像路径和同步状态后重试。');
    if (revision.status === 'fulfilled' && !revision.value)
      throw new Error('未确认 dev-brain 私有库身份，已停止读取。');
    const live = revision.status === 'fulfilled' ? revision.value : null;
    let snapshot = source.value;
    if (live) {
      try {
        snapshot = await reconcile(api, snapshot, live);
      } catch {
        throw new Error('知识库已更新，暂时无法读取完整版本。请等待镜像同步后重试。');
      }
    }
    const blocked = new Set(withdrawnPaths(snapshot.paths));
    const texts = new Set(snapshot.files.map((file) => file.path));
    for (const path of snapshot.paths) if (markdown(path) && !texts.has(path)) blocked.add(path);
    for (const file of snapshot.files) {
      const session = /\/讨论\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\//u.exec(file.path)?.[1];
      if (session && (await removed(session))) blocked.add(file.path);
      try {
        checkText(file.path + '\n' + file.raw);
      } catch {
        blocked.add(file.path);
      }
    }
    const paths = snapshot.paths.filter((p) => {
      try {
        checkText(p);
        return !blocked.has(p);
      } catch {
        return false;
      }
    });
    const allowed = new Set(paths);
    return {
      files: snapshot.files.filter((f) => allowed.has(f.path)),
      paths,
      otherCount: snapshot.otherCount,
      sha: snapshot.sha,
      status:
        (live ? '已核对私人库' : '离线副本 · 未核实最新版本') +
        (blocked.size ? ' · 已隐藏 ' + blocked.size + ' 篇受限笔记' : ''),
    };
  };
}
