import type { CompanionSources } from '../../domain/companions.ts';
import { excludesPastDiscussions } from '../../domain/discussion-recall.ts';
import type { PastTurn } from '../../domain/reading.ts';
import { webSearchPermission } from '../../domain/web-intent.ts';
import ReadingRAG from '../../../shared/reading-rag.cjs';
import { localCommands, positiveLocalScope } from './intent-policy.ts';

type SourceKey = keyof CompanionSources | 'discussions' | 'web';
const personal: SourceKey[] = ['work', 'daily', 'inbox', 'viewpoints', 'discussions'];
const labels: [RegExp, SourceKey[]][] = [
  [/^(?:个人资料|(?:项目)?知识库|dev[- ]?brain)/iu, personal],
  [/^(?:工作笔记|项目笔记|项目资料)/u, ['work']],
  [/^(?:日记|daily)/iu, ['daily']],
  [/^(?:收件箱|inbox)/iu, ['inbox']],
  [/^(?:已?归档的?)?观点/u, ['viewpoints']],
  [/^(?:过往|以前|之前|过去|历史|其他|旧)?的?(?:讨论|对话|聊天|旧话)/u, ['discussions']],
  [/^(?:书架|其他书|其它书|别的书)/u, ['shelf']],
  [/^(?:本书|这本书)/u, ['current']],
  [/^(?:联网|上网)/u, ['web']],
];

function namedSources(text: string) {
  const sources = new Set<SourceKey>();
  for (const part of text.split(/以及|或者|和|与|及|、|或/u)) {
    const target = part.replace(/^(?:我的|我们|我自己的|自己|个人(?=的|知识库)|的|\s)*/u, '');
    const label = labels.find(([pattern]) => pattern.test(target));
    if (!label) break;
    for (const key of label[1]) sources.add(key);
    if (target.replace(label[0], '').trim()) break;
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
  const deny = new Set<SourceKey | 'past-current' | 'past-shelf'>();
  if (excludesPastDiscussions(command)) deny.add('discussions');
  const forbidNotes = () => {
    deny.add('work').add('viewpoints').add('daily').add('inbox').add('discussions');
  };
  const category = /(?:只|仅)(?:查阅|读取|搜索|参考|看|翻|读|查|检索)([^。！？,;\n]+)/u.exec(command);
  if (category && !only) {
    const chosen = namedSources(category[1]);
    if (chosen.size) {
      for (const key of personal) if (!chosen.has(key)) deny.add(key);
      deny.add('current').add('shelf').add('web');
    }
  }
  const noLookup =
    /(?:别|不要|不用|无需|不)(?:再|去)?(?:查|检索|搜索)(?:了|一下)?(?:$|[，,。！？?；;\s])/u.test(command) ||
    /(?:不查|不用查|不要查|别查|不许查|不检索|不要检索|别检索|不翻)(?:任何|其他|新的|额外的|一切)?(?:资料|材料|数据库|书和资料)|\b(?:no (?:lookup|search))\b/iu.test(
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
    /(?:别|勿|禁止|排除|无需|不准|不要|不能|不得|不用|不必|不许|不)(?:再|去|从|在|使用|用|读取|读|访问|看|查看|查找|查阅|查询|检索|搜索|参考|查|搜|翻|一下|任何|\s)*/giu,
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

export function agentAccess(question: string, history: PastTurn[], selectionOnly = false) {
  const ongoing = restrictions('');
  for (const entry of history) {
    const text = localCommands(entry.question);
    if (/解除(?:之前的|刚才的)?(?:查阅|检索|范围)?限制|恢复默认范围/u.test(text)) ongoing.clear();
    if (
      /(?:接下来|后面|以后|后续|往后|从现在起|整场|一直|始终|每次|本场讨论)(?:的|问题|提问|回答|讨论|都|也|请|要|一律|继续|\s)*(?:只|仅|别|不要|禁止|不查|不许|不用|不准|无需)/u.test(
        text,
      )
    )
      for (const key of restrictions(text)) ongoing.add(key);
  }
  if (/解除(?:之前的|刚才的)?(?:查阅|检索|范围)?限制|恢复默认范围/u.test(localCommands(question)))
    ongoing.clear();
  const denied = restrictions(question);
  for (const key of ongoing) denied.add(key);
  const web = webSearchPermission(question);
  const local = (key: keyof CompanionSources | 'discussions') =>
    !selectionOnly && !web.onlyWeb && !denied.has(key);
  const pastBook = (book: 'current' | 'shelf') => local('discussions') && !denied.has(`past-${book}`);
  return { local, pastBook, web: !selectionOnly && !denied.has('web'), requested: web.requested };
}
