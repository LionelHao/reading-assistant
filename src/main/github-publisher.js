import { childEnvironment } from './infrastructure/child-environment.ts';
import { writingPaths } from './application/writing-publication.ts';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { assertNoCredentials, booksFolder, clippingInbox, discussionFilesToRemove, viewpointsFolder } from './archive-format.js';

const defaultRepository = 'LionelHao/dev-brain';
const commitMutation = `mutation($input:CreateCommitOnBranchInput!) {
  createCommitOnBranch(input:$input) { commit { oid url } }
}`;
const projectPath = /^10-Projects\/([\p{L}\p{N}_-]+)\/\1\.md$/u;
const shaPattern = /^[a-f\d]{40}$/u;
const jobPattern = /^[a-f\d]{16,64}$/u;
const reviewBranch = id => `codex/reading-assistant-${id}`;

/** 通过 GitHub CLI 使用现有凭据，HTTP 响应和参数通过标准输入输出传递。 */
export function githubApi(args, data) {
  return new Promise((resolve, reject) => {
    const input = data === undefined ? [] : ['--input', '-'];
    const child = execFile('gh', ['api', '--hostname', 'github.com', ...args, ...input], {
      env: { ...childEnvironment(), GH_PROMPT_DISABLED: '1',
        PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}` },
      timeout: 45_000,
      maxBuffer: 12 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      let result;
      try { result = stdout.trim() ? JSON.parse(stdout) : null; } catch { result = null; }
      if (error || result?.errors?.length) {
        const errors = result?.errors || [];
        const reason = errors.map(item => item.type + ' ' + item.message).join(' ') + ' ' + stderr;
        if (error?.code === 'ENOENT') {
          return reject(Object.assign(new Error('未找到 GitHub CLI。请安装 gh 后重新检查。'), { code: 'GH_NOT_INSTALLED' }));
        }
        if (/HTTP 401|not logged|gh auth login/i.test(reason)) {
          return reject(Object.assign(new Error('GitHub 尚未授权。请在终端运行 gh auth login 后重试。'), { code: 'GH_NOT_AUTHORIZED' }));
        }
        const failure = new Error('GitHub 请求失败，可在知识库同步面板重试。');
        if (/STALE_DATA|not a fast forward|expected branch|reference update failed/i.test(reason)) failure.code = 'STALE_HEAD';
        if (/GH006|protected branch|pull request is required|GH013/i.test(reason)) failure.code = 'BRANCH_PROTECTED';
        return reject(failure);
      }
      resolve(result);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(data === undefined ? undefined : JSON.stringify(data));
  });
}

/** 用 Git 对象标识校验远端内容，保留原始字节及编码。 */
export function blobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** 每次从私有库的固定快照读规则和项目，发布用明确的预期分支头。 */
export function createGitHubPublisher({ api = githubApi, repository = defaultRepository, branch = 'main',
  verifyRules = true } = {}) {
  const root = `repos/${repository}`;
  const url = `https://github.com/${repository}`;
  const ref = value => `${root}/branches/${encodeURIComponent(value)}`;
  const read = endpoint => api([endpoint]);
  const post = (endpoint, data) => api(['-X', 'POST', endpoint], data);
  const tree = sha => read(`${root}/git/trees/${sha}?recursive=1`);

  /** 读取私有仓库标识、权限、分支头及该提交的目标路径。 */
  async function snapshot() {
    const [repo, head] = await Promise.all([read(root), read(ref(branch))]);
    if (repo.full_name !== repository || repo.private !== true || repo.default_branch !== 'main' || !repo.permissions?.push) {
      throw new Error('未确认对指定私有知识库的写入权限。');
    }
    const sha = head.commit?.sha;
    if (!shaPattern.test(sha || '')) throw new Error('无法确认 GitHub 分支的当前版本。');
    const [files, rules, schema] = await Promise.all([
      tree(sha),
      verifyRules && read(`${root}/contents/AGENTS.md?ref=${sha}`),
      verifyRules && read(`${root}/contents/50-Atlas/_tags.md?ref=${sha}`),
    ]);
    if (files.truncated || (verifyRules && (!rules?.sha || !schema?.sha))) {
      throw new Error('无法完整读取该版本的知识库规则与目录。');
    }
    const projects = files.tree.flatMap(({ path, type }) => {
      const match = type === 'blob' && projectPath.exec(path);
      return match ? [match[1]] : [];
    });
    return { sha, projects: projects.sort(), protected: head.protected,
      rules: rules?.sha, schema: schema?.sha,
      files: new Map(files.tree.filter(entry => entry.type === 'blob').map(entry => [entry.path, entry.sha])) };
  }

  /** 小批量使用原子提交接口，GitHub 校验分支头后写入。 */
  async function graphCommit(target, expected, files, headline, deletions = []) {
    const fileChanges = { additions: files.map(file => ({ path: file.path, contents: file.bytes.toString('base64') })) };
    if (deletions.length) fileChanges.deletions = deletions.map(({ path }) => ({ path }));
    const result = await api(['graphql'], { query: commitMutation, variables: { input: {
      branch: { repositoryNameWithOwner: repository, branchName: target },
      expectedHeadOid: expected,
      message: { headline },
      fileChanges,
    } } });
    return result.data.createCommitOnBranch.commit.oid;
  }

  /** 大批量先传 Git blob，最后一次推进分支。分支更新走普通快进。 */
  async function gitCommit(target, expected, files, headline) {
    const entries = [];
    for (let offset = 0; offset < files.length; offset += 4) {
      const group = await Promise.all(files.slice(offset, offset + 4).map(async file => {
        const blob = await post(`${root}/git/blobs`, { content: file.bytes.toString('base64'), encoding: 'base64' });
        if (blob.sha !== file.sha) throw new Error('GitHub 返回了不同的文件校验值。');
        return { path: file.path, mode: '100644', type: 'blob', sha: blob.sha };
      }));
      entries.push(...group);
    }
    const base = await read(`${root}/git/commits/${expected}`);
    const content = await post(`${root}/git/trees`, { base_tree: base.tree.sha, tree: entries });
    const commit = await post(`${root}/git/commits`, { message: headline, tree: content.sha, parents: [expected] });
    if ((await read(ref(target))).commit.sha !== expected) throw Object.assign(new Error('GitHub 分支已更新。'), { code: 'STALE_HEAD' });
    await api(['-X', 'PATCH', `${root}/git/refs/heads/${target}`], { sha: commit.sha, force: false });
    return commit.sha;
  }

  /** 根据请求大小选择原子提交方式。 */
  function commit(target, expected, files, headline, deletions = []) {
    return files.reduce((total, file) => total + file.bytes.length, 0) <= 2 * 1024 * 1024
      ? graphCommit(target, expected, files, headline, deletions) : gitCommit(target, expected, files, headline);
  }

  /** 核对回读提交是否包含该批资料的每一份原始 Git 对象。 */
  async function verify(inputs, references, sha, published, deletions = []) {
    const head = (await read(ref(branch))).commit.sha;
    if (head !== sha) {
      const comparison = await read(`${root}/compare/${sha}...${head}`);
      if (comparison.status !== 'ahead' && comparison.status !== 'identical') {
        throw new Error('GitHub 分支暂未回读到该提交。');
      }
    }
    const current = await tree(head);
    const files = new Map(current.tree.map(entry => [entry.path, entry.sha]));
    if (current.truncated || inputs.some(file => files.get(file.path) !== file.sha) ||
        references.some(path => !files.has(path)) || deletions.some(file => files.has(file.path))) {
      throw new Error('GitHub 回读文件与本地提交内容不同。');
    }
    return {
      status: 'published', sha, head, rules: published.rules,
      url: `${url}/commit/${sha}`,
      files: inputs.map(file => ({ path: file.path,
        url: `${url}/blob/${head}/${file.path.split('/').map(encodeURIComponent).join('/')}` })),
    };
  }

  /** 受保护主分支用固定的任务分支与 PR，主分支回读前保持待合入。 */
  async function submitForReview(base, inputs, headline, jobId, deletions = []) {
    const target = reviewBranch(jobId);
    const params = new URLSearchParams({ state: 'all', head: repository.split('/')[0] + ':' + target, base: branch });
    const [existing] = await read(`${root}/pulls?${params}`);
    if (existing?.state === 'open') return { status: 'review', url: existing.html_url };
    if (existing) throw new Error('GitHub 合并请求已关闭，请检查该请求和远端内容。');
    let existingRef;
    try { existingRef = await read(ref(target)); } catch { /* may be the first attempt */ }
    if (!existingRef) {
      await post(`${root}/git/refs`, { ref: `refs/heads/${target}`, sha: base.sha });
      await commit(target, base.sha, inputs, headline, deletions);
    } else {
      const current = await tree(existingRef.commit.sha);
      const copied = new Map(current.tree.map(entry => [entry.path, entry.sha]));
      if ([...inputs, ...deletions].some(file => copied.has(file.path) && copied.get(file.path) !== file.sha)) {
        throw new Error('同步分支有不同内容，保留远端改动并等待处理。');
      }
      const missing = inputs.filter(file => !copied.has(file.path));
      const present = deletions.filter(file => copied.has(file.path));
      if (missing.length || present.length) await commit(target, existingRef.commit.sha, missing, headline, present);
    }
    const pr = await post(`${root}/pulls`, {
      title: headline, head: target, base: branch, draft: true,
      body: deletions.length ? '阅读助理同步删除已确认的讨论及其归档。合入后，应用会核对文件已从主分支移除。' :
        '阅读助理同步已确认的资料或讨论归档。合入后，应用会核对主分支中的文件。',
    });
    return { status: 'review', url: pr.html_url };
  }

  /** 冲突只允许重新读取一次并重放缺少的文件，尊重远端已经编辑过的内容。 */
  async function publish({ files, references = [], headline, project, jobId, layout = 'legacy' }) {
    if (!jobPattern.test(jobId)) throw new Error('同步任务标识无效。');
    for (const { path, bytes } of files) {
      assertNoCredentials(path);
      if (!path.endsWith('.part')) assertNoCredentials(bytes);
    }
    const inputs = files.map(file => ({ ...file, sha: blobSha(file.bytes) }));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const base = await snapshot();
      if (project && !base.projects.includes(project)) throw new Error('目标项目已经变更，请重新确认归档位置。');
      if (references.some(path => !base.files.has(path))) throw new Error('已同步的原文在 GitHub 中找不到，无法验证归档出处。');
      const folders = layout === 'areas' ? [booksFolder, viewpointsFolder] :
        [project ? `10-Projects/${project}` : clippingInbox];
      if (inputs.some(file => !folders.some(folder => file.path.startsWith(folder + '/')) || file.path.split('/').some(part =>
        !part || part === '..' || part === '.' || /[\\\x00-\x1f]/.test(part)))) throw new Error('归档路径无效。');
      if (inputs.some(file => base.files.has(file.path) && base.files.get(file.path) !== file.sha)) {
        throw new Error('GitHub 中有不同的同名内容，待同步记录已保留。');
      }
      const missing = inputs.filter(file => !base.files.has(file.path));
      if (!missing.length) return verify(inputs, references, base.sha, base);
      try {
        if (base.protected && branch === 'main') return await submitForReview(base, inputs, headline, jobId);
        const sha = await commit(branch, base.sha, missing, headline);
        return await verify(inputs, references, sha, base);
      } catch (error) {
        if (error.code === 'BRANCH_PROTECTED' && branch === 'main') return submitForReview(base, inputs, headline, jobId);
        if (error.code !== 'STALE_HEAD' || attempt) throw error;
      }
    }
  }

  /** 撤销待合入的旧上传，再按已核对的分支头移除这一会话的文件。 */
  async function removeDiscussion(scope) {
    if (![scope.jobId, ...scope.uploadIds, ...scope.archiveIds.map(job => job.id)].every(id => jobPattern.test(id))) {
      throw new Error('讨论删除任务标识无效。');
    }
    let base = await snapshot();
    if (scope.uploadIds.length) {
      const targets = new Set(scope.uploadIds.map(reviewBranch));
      const pages = await api(['--paginate', '--slurp', `${root}/pulls?state=open&base=${encodeURIComponent(branch)}&per_page=100`]);
      const matching = pages.flat().filter(pr => pr.head?.repo?.full_name === repository && targets.has(pr.head.ref));
      for (const pr of matching) {
        await api(['-X', 'PATCH', `${root}/pulls/${pr.number}`], { state: 'closed' });
      }
      if (matching.length) base = await snapshot();
    }
    const headline = '阅读助理：删除讨论和对应观点';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const deletions = discussionFilesToRemove(base.files.keys(), scope).map(path => ({ path, sha: base.files.get(path) }));
      if (!deletions.length) return { status: 'published', head: base.sha };
      try {
        if (base.protected && branch === 'main') return await submitForReview(base, [], headline, scope.jobId, deletions);
        const sha = await commit(branch, base.sha, [], headline, deletions);
        return await verify([], [], sha, base, deletions);
      } catch (error) {
        if (error.code === 'BRANCH_PROTECTED' && branch === 'main') return submitForReview(base, [], headline, scope.jobId, deletions);
        if (error.code !== 'STALE_HEAD' || attempt) throw error;
        base = await snapshot();
      }
    }
  }

  /** 独立资料只允许更新既有回执对应的版本，不能借普通归档的授权发布。 */
  async function publishReflection({ path, content, expected, allowed }) {
    const match = /^20-Areas\/阅读\/(长期问题|思想回顾)\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json$/u.exec(path);
    if (typeof path !== 'string' || !match || typeof content !== 'string' || typeof allowed !== 'function' ||
        (expected !== null && (typeof expected !== 'string' || !shaPattern.test(expected)))) {
      throw new Error('回顾同步参数无效。');
    }
    const record = JSON.parse(content, (_, value) => {
      if (typeof value === 'string') assertNoCredentials(value);
      return value;
    });
    if (record?.id !== match[2] || record.schema !== 1) throw new Error('回顾同步路径与内容不一致。');
    const bytes = Buffer.from(content);
    const file = { path, bytes, sha: blobSha(bytes) };
    if (await allowed() !== true) throw new Error('回顾同步范围已变化。');
    const base = await snapshot();
    const existing = base.files.get(path) ?? null;
    if (existing !== file.sha && existing !== expected) throw new Error('远端版本已变化，保留两边的记录，请核对。');
    if (existing !== file.sha && base.protected) throw new Error('主分支受保护，本次记录未提交。');
    // The private-repository check can take time. Revalidate the exact approved
    // scope immediately before the only write. Never retry a changed branch.
    if (await allowed() !== true) throw new Error('回顾同步范围已变化。');
    const sha = existing === file.sha ? base.sha :
      await graphCommit(branch, base.sha, [file], '阅读助理：同步' + match[1]);
    if (!shaPattern.test(sha)) throw new Error('未取得有效的回顾同步提交。');
    await verify([file], [], sha, base);
    return file.sha;
  }

  /** A publication owns one directory. Never route it through the archive queue or PR fallback. */
  async function publishWriting({ id, folder, content, previous, mode, allowed, beforeCommit }) {
    if (branch !== 'main' || typeof content !== 'string' || !content.startsWith('# ') || !content.isWellFormed() ||
        !Array.isArray(previous) || previous.some(oid => typeof oid !== 'string' || !shaPattern.test(oid)) ||
        !['create', 'retry', 'verify'].includes(mode) || typeof allowed !== 'function' ||
        typeof beforeCommit !== 'function') {
      throw new Error('作品发布参数无效。');
    }
    const { path, historyPath } = writingPaths(id, folder, previous.length + 1);
    assertNoCredentials(path);
    assertNoCredentials(content.slice(2));
    const bytes = Buffer.from(content);
    const oid = blobSha(bytes);
    const inputs = [path, historyPath].map(path => ({ path, bytes, sha: oid }));
    const history = previous.map((sha, i) => ({ path: writingPaths(id, folder, i + 1).historyPath, sha }));
    const targets = new Set([...history, ...inputs].map(file => file.path));
    const directory = path.slice(0, path.lastIndexOf('/') + 1);
    if (allowed() !== true) throw new Error('定稿已变化，请重新核对。');
    const base = await snapshot();
    if (base.protected !== false) throw new Error('主分支受保护或状态不明，未提交作品。');
    const current = base.files.get(path);
    const existing = base.files.get(historyPath);
    // Only a previously confirmed task may reconcile a lost response. A pre-existing
    // identical pair on the first attempt can belong to another work with the same short ID.
    const complete = mode !== 'create' && current === oid && existing === oid;
    if (history.some(file => base.files.get(file.path) !== file.sha) ||
        [...base.files.keys()].some(file => file.startsWith(directory) && !targets.has(file)) ||
        (!complete && (mode === 'verify' || current !== previous.at(-1) || existing !== undefined))) {
      throw new Error('远端作品或历史版本有变化，请先核对。');
    }
    if (allowed() !== true) throw new Error('定稿已变化，请重新核对。');
    if (!complete) beforeCommit();
    const commit = complete ? base.sha : await graphCommit(branch, base.sha, inputs, '阅读助理：发布作品');
    if (typeof commit !== 'string' || !shaPattern.test(commit)) throw new Error('无法核对作品提交。');
    await verify([...history, ...inputs], [], commit, base);
    return { oid, commit };
  }

  return { repository, snapshot, publish, removeDiscussion, publishReflection, publishWriting };
}
