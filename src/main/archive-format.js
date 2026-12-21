import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { sourcesForTransfer } from './web-citation.js';

const chunkSize = 1024 * 1024;
const splitAbove = 3 * chunkSize;
const hash = value => createHash('sha256').update(value).digest('hex');
export const booksFolder = '20-Areas/阅读/书籍';
export const viewpointsFolder = '20-Areas/观点';
export const clippingInbox = '00-Inbox/Clippings'; // 旧授权任务的原始位置

/** 用 JSON 字符串写出合法 YAML 字段，标题或来源里的特殊字符不会破坏文档。 */
function frontmatter(fields) {
  return '---\n' + Object.entries(fields).filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n') + '\n---\n\n';
}

/** 生成 GitHub 文件链接友好的稳定名称，去掉路径分隔符和控制字符。 */
function safeTitle(value) {
  const title = value.normalize('NFKC').replace(/[^\p{L}\p{N} _-]+/gu, '').trim();
  return [...title].slice(0, 60).join('') || '阅读资料';
}

/** 对路径的每一级编码，使 Markdown 链接能安全指向含中文和空格的文件。 */
function relativeLink(from, to) {
  return posix.relative(posix.dirname(from), to).split('/').map(encodeURIComponent).join('/');
}

/** 在上传之前拦截常见令牌、私钥及明文凭据，错误消息不包含命中的文字。 */
export function assertNoCredentials(value) {
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : value;
  const knownToken = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{24,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/u;
  const assignedSecret = /^\s*(?:export\s+)?[A-Z][A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|CLIENT_SECRET|PRIVATE_KEY)\s*=\s*['"]?[A-Za-z0-9_+./=-]{16,}/mu;
  if (knownToken.test(text) || assignedSecret.test(text)) {
    throw new Error('待同步内容里检测到疑似凭据。该批资料已留在本机，请清除凭据后重新导入。');
  }
}

/** 超大文本分片保留原始字节、排列顺序、长度和总 SHA-256。 */
export function storageFiles(path, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  assertNoCredentials(bytes);
  if (bytes.length <= splitAbove) return [{ path, bytes }];
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const name = `${String(parts.length + 1).padStart(4, '0')}.part`;
    parts.push({ path: `${path}.parts/${name}`, bytes: bytes.subarray(offset, offset + chunkSize) });
  }
  const manifest = {
    original: posix.basename(path), bytes: bytes.length, sha256: hash(bytes),
    order: parts.map(part => posix.basename(part.path)),
  };
  return [{ path: `${path}.parts/index.json`, bytes: Buffer.from(JSON.stringify(manifest, null, 2) + '\n') }, ...parts];
}

/** 让其他笔记仍然能通过固定的 Markdown 路径找到超长正文。 */
function markdownFiles(path, content) {
  const files = storageFiles(path, content);
  if (files[0].path === path) return files;
  const link = relativeLink(path, files[0].path);
  return [{ path, bytes: Buffer.from(`# 完整正文\n\n[查看分片顺序和校验值](${link})。\n`) }, ...files];
}

/** 封装已进口材料的可读文本及 TXT 原始字节，PDF 全文保留页数。 */
export async function documentArchive(library, id, { layout = 'areas', project = '' } = {}) {
  const { item, body } = await library.text(id);
  const base = layout === 'areas' ? booksFolder : project ? `10-Projects/${project}/参考` : clippingInbox;
  const folder = `${base}/${safeTitle(item.title)}-${id.slice(0, 12)}`;
  const note = `${folder}/资料.md`;
  const bodyPath = `${folder}/全文.txt`;
  const source = item.kind === 'pdf'
    ? body.pages.map((page, index) => `## 第 ${index + 1} 页\n\n${page}`).join('\n\n')
    : body.text;
  const readable = storageFiles(bodyPath, source || '');
  const original = item.kind === 'txt' ? storageFiles(`${folder}/原始.txt`, await library.original(id)) : [];
  const details = [
    `[全文](${relativeLink(note, readable[0].path)})`,
    original.length ? `[TXT 原始字节](${relativeLink(note, original[0].path)})` : '',
  ].filter(Boolean);
  const metadata = frontmatter({ type: 'note', project, created: item.importedAt.slice(0, 10),
    updated: item.importedAt.slice(0, 10), source: item.source });
  const page = `${metadata}# ${safeTitle(item.title)}\n\n格式：${item.kind.toUpperCase()}\n版本：\`${id}\`\n\n${details.join(' · ')}\n`;
  return { title: item.title, folder, note, text: readable[0].path,
    files: [{ path: note, bytes: Buffer.from(page) }, ...readable, ...original] };
}

function renderTurn(turn, index, path, document, documentId) {
  const sources = sourcesForTransfer(turn).map(source => {
    if (source.kind === 'web') {
      // Keep third-party titles and excerpts as literal Markdown text, including embedded links and HTML.
      const literal = value => value.replace(/[&<>\\\[\]`*_~!|]/gu, character => `&#${character.codePointAt(0)};`);
      const url = source.url.replace(/[<>]/gu, encodeURIComponent);
      const location = [`[原网页](<${url}>)`, source.retrievedAt && '查阅于 ' + source.retrievedAt,
        source.publishedAt && '发布于 ' + source.publishedAt,
        source.sourceStart !== undefined && (source.sourceEnd === undefined ? `起始位置 ${source.sourceStart}` :
          `字符 [${source.sourceStart}, ${source.sourceEnd})`), source.contentHash && 'SHA-256 ' + source.contentHash]
        .filter(Boolean).join(' · ');
      return `[${source.number}] 公开网页 · ${literal(source.title.replace(/\s+/gu, ' '))}（${location}）\n\n> ${literal(source.text).replace(/\n/g, '\n> ')}`;
    }
    const label = `[${source.number}] ${source.title}${source.page ? ` · 第 ${source.page} 页` : ''}`;
    const origin = source.document === documentId ? `[全文](${relativeLink(path, document.text)})`
      : source.url?.startsWith('https://github.com/') ? `[原文](${source.url})` : '';
    const location = [origin, source.locator].filter(Boolean).join(' · ');
    return `${label}${location ? `（${location}）` : ''}\n\n> ${source.text.replace(/\n/g, '\n> ')}`;
  });
  // 旧版镜像与本机解析器都把带引用区的记录视为非独立记录。即使正文未标号，
  // 依赖本机材料的答复也只能在本机核验后回读，不能从镜像恢复其依据。
  if (turn.requiresLocalReview || turn.sources.some(source => source?.memory || source?.localOnly))
    sources.push('<!-- requires-local-review -->');
  return [`## 第 ${index + 1} 轮`, '### 提问', turn.question,
    `### 回复（${turn.state}）`, turn.reply || '（没有可见回复）',
    ...(sources.length ? ['### 引用', sources.join('\n')] : [])].join('\n\n');
}

/** 每轮结束后写一份独立的记录。 */
export function discussionRecord(snapshot, document) {
  const { sessionId, document: documentId, anchor, turn, index, createdAt } = snapshot;
  const path = document.folder + '/讨论/' + sessionId + '/第' + String(index + 1).padStart(4, '0') + '轮.md';
  const date = (turn.createdAt || createdAt).slice(0, 10);
  const selected = anchor.text ? '\n\n> ' + anchor.text.replace(/\n/g, '\n> ') : '';
  const page = anchor.page ? ' · 第 ' + anchor.page + ' 页' : '';
  const content = frontmatter({ type: 'note', created: date, updated: date }) +
    '# 阅读讨论\n\n[原文](' + relativeLink(path, document.text) + ')' + page + selected + '\n\n' +
    renderTurn(turn, index, path, document, documentId) + '\n';
  return markdownFiles(path, content);
}

/** 同一次提交保存获批对话和独立观点，保留原文及其他已引用来源的位置。 */
export function discussionArchive(snapshot, document, viewpoint, jobId, layout = 'areas') {
  const project = layout === 'legacy' ? snapshot.project : undefined;
  const discussionFolder = layout === 'areas' ? document.folder + '/讨论' : `10-Projects/${project}/讨论`;
  const viewpointFolder = layout === 'areas' ? viewpointsFolder : `10-Projects/${project}/观点`;
  const suffix = jobId.slice(0, 16);
  const discussion = `${discussionFolder}/阅读讨论-${suffix}.md`;
  const view = `${viewpointFolder}/${safeTitle(viewpoint.title)}-${suffix}.md`;
  const date = snapshot.approvedAt.slice(0, 10);
  const fields = { type: 'note', project, created: date, updated: date };
  const turns = snapshot.turns.map((turn, index) => renderTurn(turn, index, discussion, document, snapshot.document));
  const discussionText = `${frontmatter(fields)}# 阅读讨论\n\n[观点](${relativeLink(discussion, view)}) · [资料](${relativeLink(discussion, document.note)})\n\n${snapshot.anchor.page ? `原文第 ${snapshot.anchor.page} 页\n\n` : ''}> ${snapshot.anchor.text.replace(/\n/g, '\n> ')}\n\n${turns.join('\n\n')}\n`;
  const viewpointText = `${frontmatter(fields)}# ${safeTitle(viewpoint.title)}\n\n${viewpoint.markdown}\n\n[获批讨论](${relativeLink(view, discussion)}) · [原文](${relativeLink(view, document.text)})\n`;
  return { discussion, view, files: [...document.files, ...markdownFiles(discussion, discussionText), ...markdownFiles(view, viewpointText)] };
}

/** 仅匹配该会话的逐轮 Markdown、授权快照、对应观点及它们的分片。 */
export function discussionFilesToRemove(paths, { document, sessionId, archiveIds }) {
  const archives = new Map(archiveIds.map(({ id, project }) => [id.slice(0, 16), project]));
  const version = '-' + document.slice(0, 12);
  return [...paths].filter(path => {
    const markdown = /^(.*\.md)(?:\.parts\/(?:index\.json|\d{4,}\.part))?$/u.exec(path)?.[1];
    if (!markdown) return false;
    const name = posix.basename(markdown, '.md');
    const folder = posix.dirname(markdown);
    const parent = posix.dirname(folder);
    const bookDiscussion = posix.basename(folder) === '讨论' && posix.dirname(parent) === booksFolder && parent.endsWith(version);
    if (posix.basename(folder) === sessionId && posix.basename(parent) === '讨论' && /^第\d{4,}轮$/u.test(name)) {
      const book = posix.dirname(parent);
      return posix.dirname(book) === booksFolder && book.endsWith(version);
    }
    const suffix = name.slice(-16);
    if (!name.endsWith('-' + suffix) || !archives.has(suffix)) return false;
    const project = archives.get(suffix);
    const projectFolder = project && `10-Projects/${project}`;
    if (folder === viewpointsFolder || (projectFolder && folder === projectFolder + '/观点')) return true;
    return name === '阅读讨论-' + suffix && (bookDiscussion || (projectFolder && folder === projectFolder + '/讨论'));
  });
}
