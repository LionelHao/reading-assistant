import type { CompanionSources } from '../../domain/companions.ts';
import { excludesPastDiscussions } from '../../domain/discussion-recall.ts';
import type { PastTurn } from '../../domain/reading.ts';
import { webSearchPermission } from '../../domain/web-intent.ts';
import ReadingRAG from '../../../shared/reading-rag.cjs';
import { localCommands, positiveLocalScope } from './intent-policy.ts';

type SourceKey = keyof CompanionSources | 'discussions' | 'web';
const personal: SourceKey[] = ['work', 'daily', 'inbox', 'viewpoints', 'discussions'];
const labels: [RegExp, SourceKey[]][] = [
  [/^(?:个人资料|资料库|(?:项目)?知识库|dev[- ]?brain)/iu, personal],
  [/^(?:工作笔记|知识笔记|项目(?:笔记|资料|目录)?)/u, ['work']],
  [/^(?:日记|daily)/iu, ['daily']],
  [/^(?:收件箱|随手记|网页剪藏|inbox)/iu, ['inbox']],
  [/^(?:已?归档的?)?(?:个人)?观点/u, ['viewpoints']],
  [/^(?:过往|以前|之前|过去|历史|其他|旧)?的?(?:讨论|对话|聊天|旧话)/u, ['discussions']],
  [/^(?:书架|其他书|其它书|别的书)/u, ['shelf']],
  [/^(?:本书|这本书|本文|本篇|(?:当前|这篇|这份)的?(?:文档|文章|资料))/u, ['current']],
  [/^(?:联网|上网)/u, ['web']],
];

function namedSources(text: string) {
  const sources = new Set<SourceKey>();
  for (const part of text.split(/以及|或者|和|与|及|、|或/u)) {
    const raw = part.replace(/^(?:我的|我们|我自己的|自己|个人(?=的|知识库)|的|\s)*/u, '');
    // A named subset such as “知识库里的日记” takes precedence over its parent.
    const child = raw.replace(/^(?:个人)?(?:知识库|资料库)(?:里(?:面)?|中|内)?的?/u, '');
    const target = child !== raw && labels.some(([pattern]) => pattern.test(child)) ? child : raw;
    const label = labels.find(([pattern]) => pattern.test(target));
    if (!label) break;
    for (const key of label[1]) sources.add(key);
    if (
      target
        .replace(label[0], '')
        .trim()
        .replace(/^的?(?:目录|清单|列表)$/u, '')
    )
      break;
  }
  return sources;
}

// Only an explicit restriction in reader-authored text can subtract a capability.
// Never infer a task or grant a source from a topic, title, tool result or model reply.
function restrictions(question: string) {
  const command = localCommands(question);
  const limit = ReadingRAG.explicitScope(command);
  // The shared mobile policy treats a lone exclusion as "current". Here the
  // remaining sources are independently usable unless the reader says "only".
  const exclusive = /只|仅|限于|\b(?:only|solely)\b/iu.test(command);
  const only = positiveLocalScope(command) ?? (limit === 'selection' || exclusive ? limit : null);
  const deny = new Set<SourceKey | 'past-current' | 'past-shelf' | 'files' | 'body'>();
  // An ordinary request to browse can lead to a later read. Explicit limits on
  // depth must also cover previews returned by the older inventory tools.
  if (
    /(?:只|仅)(?:列出?|列举|浏览|查看|看)(?:一下)?(?:我的)?(?:个人)?(?:知识库|资料库|日记|收件箱|笔记)?的?(?:目录|文件夹)(?:(?:和|及|与|、)(?:各自的?)?(?:文档数|数量|篇数))?(?=$|[，,。！？?；;\s])/u.test(
      command,
    )
  )
    deny.add('files').add('body');
  if (
    /(?:别|勿|禁止|不要|不用|不许|不准|不)(?:再|去)?(?:读取|查阅|查看|打开|读|看)(?:任何|文档的?|文件的?|笔记的?)?(?:正文|原文)|(?:只|仅)(?:列出?|列举|看)(?:文档|笔记)?(?:标题|文件名)/u.test(
      command,
    )
  )
    deny.add('body');
  if (excludesPastDiscussions(command)) deny.add('discussions');
  const forbidNotes = () => {
    deny.add('work').add('viewpoints').add('daily').add('inbox').add('discussions');
  };
  const category =
    /(?:只|仅)(?:列出|列举|浏览|查看|列|查阅|读取|搜索|参考|看|翻|读|查|检索)([^。！？,;\n]+)/u.exec(command);
  if (category && (!only || only === 'projects')) {
    const chosen = namedSources(category[1]);
    if (chosen.size) {
      for (const key of personal) if (!chosen.has(key)) deny.add(key);
      if (!chosen.has('current')) deny.add('current');
      if (!chosen.has('shelf')) deny.add('shelf');
      deny.add('web');
    }
  }
  const noLookup =
    /(?:别|不要|不用|无需|不)(?:再|去)?(?:查|检索|搜索)(?:了|一下)?(?:$|[，,。！？?；;\s])/u.test(command) ||
    /(?:不查|不用查|不要查|别查|不许查|不检索|不要检索|别检索|不翻)(?:任何|其他|新的|额外的|一切)?(?:资料(?!库)|材料|数据库|书和资料)|\b(?:no (?:lookup|search))\b/iu.test(
      command,
    );
  if (noLookup || only === 'selection') {
    forbidNotes();
    deny.add('current').add('shelf').add('web');
  }
  if (only === 'current') deny.add('shelf');
  if (only === 'projects' || only === 'other') deny.add('current');
  if (only === 'projects') deny.add('shelf');
  if (only && only !== 'projects' && only !== 'all') forbidNotes();
  if (only) deny.add('web');
  for (const match of command.matchAll(
    /(?:别|勿|禁止|排除|无需|不准|不要|不能|不得|不用|不必|不许|不)(?:再|去|从|在|使用|用|列出|列举|浏览|列|读取|读|访问|看|查看|查找|查阅|查询|检索|搜索|参考|查|搜|翻|一下|任何|\s)*/giu,
  )) {
    const rest = command.slice(match.index + match[0].length).split(/[。！？,;\n]/u, 1)[0];
    for (const key of namedSources(rest)) {
      deny.add(key);
      // “只查旧讨论” skips book searches. “不要查其他书” also
      // excludes old answers that depend on those books.
      if (key === 'current' || key === 'shelf') deny.add(`past-${key}`);
    }
  }
  return deny;
}

// Treat an explicit, named project as a restriction, never as a grant.
function projectLimit(question: string) {
  // Preserve just a quoted identifier, without treating quoted commands as permissions.
  const text = localCommands(
    question.replace(
      /["“「《`‘]([\p{L}\d_.-]{1,100})["”」》`’](?=\s*的?项目)|(?<=项目)["“「《`‘]([\p{L}\d_.-]{1,100})["”」》`’]/gu,
      '$1$2',
    ),
  );
  const match =
    /(?:仅限|限于|只|仅)(?:允许|能|可)?(?:在|从|用|查看|查阅|搜索|检索|参考|读取|看|翻|查|搜)?\s*(?:我的)?(?:项目\s*[:：]?\s*([\p{L}\d_.-]+?)(?:的?(?:笔记|资料|文档|里|中))?|([\p{L}\d_.-]+?)\s*的?项目(?:笔记|资料|文档)?)(?=[,。!?;，！？；\s]|$)/iu.exec(
      text,
    );
  const name = match?.[1] ?? match?.[2];
  if (
    !name ||
    /^(?:笔记|资料|文档|目录|清单|列表|所有|全部|各个|各|我|这个|本|当前|该|这些|\.\.?|的笔记|的资料)$/u.test(
      name,
    )
  )
    return;
  return name.toLowerCase();
}

export function agentAccess(question: string, history: PastTurn[], selectionOnly = false) {
  const ongoing = restrictions('');
  const projects = new Set<string>();
  const remember = (raw: string) => {
    const name = projectLimit(raw);
    if (name) projects.add(name);
  };
  const reset = () => {
    ongoing.clear();
    projects.clear();
  };
  for (const entry of history) {
    const text = localCommands(entry.question);
    if (/解除(?:之前的|刚才的)?(?:查阅|检索|范围)?限制|恢复默认范围/u.test(text)) reset();
    if (
      /(?:接下来|后面|以后|后续|往后|从现在起|整场|一直|始终|每次|本场讨论)(?:的|问题|提问|回答|讨论|都|也|请|要|一律|继续|\s)*(?:只|仅|别|不要|禁止|不查|不许|不用|不准|无需)/u.test(
        text,
      )
    ) {
      remember(entry.question);
      for (const key of restrictions(text)) ongoing.add(key);
    }
  }
  if (/解除(?:之前的|刚才的)?(?:查阅|检索|范围)?限制|恢复默认范围/u.test(localCommands(question))) reset();
  remember(question);
  const denied = restrictions(question);
  for (const key of ongoing) denied.add(key);
  if (projects.size) {
    for (const key of [...personal, 'current', 'shelf', 'web'] as const)
      if (key !== 'work' || projects.size > 1) denied.add(key);
  }
  const web = webSearchPermission(question);
  const local = (key: keyof CompanionSources | 'discussions') =>
    !selectionOnly && !web.onlyWeb && !denied.has(key);
  const pastBook = (book: 'current' | 'shelf') => local('discussions') && !denied.has(`past-${book}`);
  return {
    local,
    pastBook,
    project: [...projects][0],
    foldersOnly: denied.has('files'),
    namesOnly: denied.has('body'),
    web: !selectionOnly && !denied.has('web'),
    requested: web.requested,
  };
}
