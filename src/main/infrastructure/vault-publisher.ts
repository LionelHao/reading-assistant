import { createHash } from 'node:crypto';
import { z } from 'zod';
import { editableVaultPath } from '../domain/vault-catalog.ts';

type Api = (args: string[], data?: unknown) => Promise<unknown>;
const repository = 'LionelHao/dev-brain';
const root = `repos/${repository}`;
const hash = z.string().regex(/^[0-9a-f]{40}$/u);
const request = z.strictObject({
  path: z.string().min(1).max(1024),
  baseOid: hash.nullable(),
  raw: z
    .string()
    .min(1)
    .max(2 * 1024 * 1024),
});
const identity = z.object({
  full_name: z.literal(repository),
  private: z.literal(true),
  default_branch: z.literal('main'),
  permissions: z.object({ push: z.literal(true) }),
});
const branch = z.object({
  name: z.literal('main'),
  protected: z.boolean(),
  commit: z.object({ sha: hash }),
});
const entry = z.object({ path: z.string().min(1), type: z.string(), mode: z.string(), sha: hash });
const directory = z.object({ truncated: z.literal(false), tree: z.array(entry) });
const document = z.object({ type: z.literal('file'), sha: hash, content: z.string().min(1) });
const committed = z.object({
  data: z.object({ createCommitOnBranch: z.object({ commit: z.object({ oid: hash }) }) }),
  errors: z.array(z.unknown()).max(0).optional(),
});
const comparison = z.object({ status: z.enum(['ahead', 'identical']) });
const mutation = `mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}`;

const stale = '远端笔记已经变化。请刷新知识库，核对原文与草稿后再保存。';
const protectedBranch = '知识库主分支受保护，未提交笔记。请按仓库审核流程处理。';
const uncertain = '无法确认笔记是否已经写入。请先刷新知识库并核对远端版本，应用不会自动重发。';
class PublishError extends Error {}

function blobId(bytes: Buffer) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}
function normalized(path: string) {
  return path.normalize('NFC').toLowerCase();
}
function validate(input: z.infer<typeof request>) {
  const parsed = request.safeParse(input);
  if (!parsed.success) throw new PublishError('笔记路径、版本或内容无效。');
  const { path, raw, baseOid } = parsed.data;
  if (
    Buffer.from(path).toString() !== path ||
    !editableVaultPath(path) ||
    (baseOid === null &&
      !/^(?:Daily\/\d{4}-\d{2}-\d{2}|00-Inbox\/随手记|30-Knowledge\/[^/]+)\.md$/u.test(path))
  )
    throw new PublishError('该位置不支持此项操作，请核对笔记路径。');
  const bytes = Buffer.from(raw);
  if (bytes.length > 2 * 1024 * 1024 || bytes.toString() !== raw || raw.includes('\0') || !raw.trim()) {
    throw new PublishError('请检查笔记内容和编码，单篇笔记最大为 2 MiB。');
  }
  return { path, bytes, baseOid, oid: blobId(bytes) };
}

function fileAt(files: Map<string, z.infer<typeof entry>>, path: string) {
  const parts = path.split('/');
  const parents = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
  if (files.has(path) && parents.some((folder) => !files.has(folder)))
    throw new PublishError('远端文件所在目录不完整，请刷新知识库。');
  // A different spelling in Git could map to the same file on a Mac mirror.
  const names = new Map([...parents, path].map((p) => [normalized(p), p]));
  for (const file of files.values()) {
    const name = names.get(normalized(file.path));
    if (!name) continue;
    const regular =
      name === path
        ? file.type === 'blob' && file.mode === '100644'
        : file.type === 'tree' && file.mode === '040000';
    if (name !== file.path || !regular) throw new PublishError('远端有重名或非常规文件，请先核对目录。');
  }
  return files.get(path)?.sha ?? null;
}

/** Only the final, confirmed file crosses this boundary. Never retry an uncertain mutation. */
export function createVaultPublisher(api: Api) {
  const read = (endpoint: string) => api([root + endpoint]);
  const main = async () => branch.parse(await read('/branches/main'));
  async function filesAt(sha: string) {
    const { tree } = directory.parse(await read(`/git/trees/${sha}?recursive=1`));
    const files = new Map(tree.map((item) => [item.path, item]));
    if (files.size !== tree.length) throw new Error('知识库目录重复。');
    return files;
  }

  async function checkRules(files: Map<string, z.infer<typeof entry>>, sha: string, path: string) {
    const required = ['AGENTS.md', '50-Atlas/_tags.md', '50-Atlas/_index.md'];
    for (const key of files.keys()) {
      if (key.endsWith('/AGENTS.md') && path.startsWith(key.slice(0, -'AGENTS.md'.length)))
        required.push(key);
    }
    await Promise.all(
      required.map(async (key) => {
        const encoded = key.split('/').map(encodeURIComponent).join('/');
        const result = document.parse(await read(`/contents/${encoded}?ref=${sha}`));
        if (
          fileAt(files, key) !== result.sha ||
          blobId(Buffer.from(result.content, 'base64')) !== result.sha
        ) {
          throw new PublishError('无法核实该版本的知识库规则与索引，未提交笔记。');
        }
      }),
    );
  }

  async function publish(input: z.infer<typeof request>) {
    const { path, bytes, oid, baseOid } = validate(input);
    let submitted = false;
    try {
      const [repo, head] = await Promise.all([read(''), main()]);
      if (!identity.safeParse(repo).success) {
        throw new PublishError('无法确认对指定私有知识库的写入权限，未提交笔记。');
      }
      const expected = head.commit.sha;
      const files = await filesAt(expected);
      const current = fileAt(files, path);
      if (current !== oid && current !== baseOid) throw new PublishError(stale);
      if (head.protected && current !== oid) throw new PublishError(protectedBranch);
      await checkRules(files, expected, path);
      // Also reconciles a lost response when the reader explicitly retries.
      if (current === oid) return { commit: expected, oid, unchanged: true };
      submitted = true;
      const result = committed.parse(
        await api(['graphql'], {
          query: mutation,
          variables: {
            input: {
              branch: { repositoryNameWithOwner: repository, branchName: 'main' },
              expectedHeadOid: expected,
              message: { headline: '阅读助理：保存个人笔记' },
              fileChanges: { additions: [{ path, contents: bytes.toString('base64') }] },
            },
          },
        }),
      );
      const commit = result.data.createCommitOnBranch.commit.oid;
      if (commit === expected) throw new PublishError(uncertain);
      const latest = (await main()).commit.sha;
      if (latest !== commit) comparison.parse(await read(`/compare/${commit}...${latest}`));
      if (fileAt(await filesAt(latest), path) !== oid) throw new PublishError(uncertain);
      return { commit, oid, unchanged: false };
    } catch (error) {
      if (error instanceof PublishError) throw error;
      if (error instanceof Error && 'code' in error) {
        if (error.code === 'STALE_HEAD') throw new PublishError(stale);
        if (error.code === 'BRANCH_PROTECTED') throw new PublishError(protectedBranch);
        if (!submitted && (error.code === 'GH_NOT_INSTALLED' || error.code === 'GH_NOT_AUTHORIZED')) {
          throw new PublishError('请先安装 GitHub CLI 并登录 GitHub，再保存笔记。');
        }
      }
      throw new PublishError(submitted ? uncertain : '无法读取完整的知识库版本。请检查网络和 GitHub 连接。');
    }
  }
  return { publish };
}
