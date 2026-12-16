import type { CompanionSources } from '../../domain/companions.ts';
import type { PastTurn } from '../../domain/reading.ts';
import { webSearchPermission } from '../../domain/web-intent.ts';
import ReadingRAG from '../../../shared/reading-rag.cjs';
import { localCommands, positiveLocalScope } from './intent-policy.ts';

// Only an explicit restriction in reader-authored text can subtract a capability.
// Never infer a task or grant a source from a topic, title, tool result or model reply.
function restrictions(question: string) {
  const command = localCommands(question);
  const limit = ReadingRAG.explicitScope(command);
  const only = positiveLocalScope(command) ?? (limit === 'selection' || limit === 'current' ? limit : null);
  const deny = new Set<keyof CompanionSources | 'web'>();
  const forbidNotes = () => {
    deny.add('work').add('viewpoints').add('daily').add('inbox');
  };
  const noLookup =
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
    /(?:别|勿|禁止|不要|不准|无需|不用|不必|不许|不)(?:再|去|用|看|查看|查阅|查询|检索|搜索|参考|查|搜|翻|一下|我的|个人|其他|的|\s)*(知识库|工作笔记|项目笔记|书架|其他书|本书|这本书|日记|收件箱|归档观点|联网|上网|dev-brain)/giu,
  )) {
    switch (match[1]) {
      case '本书':
      case '这本书':
        deny.add('current');
        break;
      case '书架':
      case '其他书':
        deny.add('shelf');
        break;
      case '工作笔记':
      case '项目笔记':
        deny.add('work');
        break;
      case '日记':
        deny.add('daily');
        break;
      case '收件箱':
        deny.add('inbox');
        break;
      case '归档观点':
        deny.add('viewpoints');
        break;
      case '联网':
      case '上网':
        deny.add('web');
        break;
      default:
        forbidNotes();
    }
  }
  return deny;
}

export function agentAccess(question: string, history: PastTurn[], selectionOnly = false) {
  let ongoing = restrictions('');
  for (const entry of history) {
    const text = localCommands(entry.question);
    if (/解除(?:之前的|刚才的)?(?:查阅|检索|范围)?限制|恢复默认范围/u.test(text)) ongoing.clear();
    if (
      /(?:接下来|后面|以后|后续|往后|从现在起|整场|一直|始终|每次|本场讨论)(?:的|问题|提问|回答|讨论|都|也|请|要|一律|继续|\s)*(?:只|仅|别|不要|禁止|不查|不许|不用|不准|无需)/u.test(
        text,
      )
    )
      ongoing = restrictions(text);
  }
  if (/解除(?:之前的|刚才的)?(?:查阅|检索|范围)?限制|恢复默认范围/u.test(localCommands(question)))
    ongoing.clear();
  const denied = restrictions(question);
  for (const key of ongoing) denied.add(key);
  const web = webSearchPermission(question);
  const local = (key: keyof CompanionSources) => !selectionOnly && !web.onlyWeb && !denied.has(key);
  return { local, web: !selectionOnly && !denied.has('web'), requested: web.requested };
}
