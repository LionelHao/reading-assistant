import { z } from 'zod';
import type { RetrievalBounds, RetrievalPlan } from '../../domain/reading.ts';
import { publicQueryGuards } from '../../domain/companion-turn.ts';
import { isSafePublicQuery } from '../../domain/web-intent.ts';
import type { DiscussionRun } from '../graphs/ports.ts';
import {
  automaticSources,
  comparesSelection,
  excludesShelfOrigin,
  permitsDiscussion,
  selectionIsLookupTopic,
} from '../graphs/intent-policy.ts';
import { companionWindow } from '../graphs/companion-context.ts';
import { complete, withEvidence } from './answer.ts';

const field = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);
const proposal = z.strictObject({
  discussion: z.enum(['reflect', 'explore']).optional(),
  scope: z.enum(['selection', 'current', 'other', 'shelf', 'projects', 'all']),
  queries: z
    .array(z.strictObject({ aspect: field, localQuery: field.optional(), webQuery: field.optional() }))
    .max(3),
  clarification: z
    .string()
    .min(1)
    .max(256)
    .refine((text) => Boolean(text.trim()))
    .optional(),
});
const invalid = '检索规划格式无效，本轮未执行检索。';
const needsPublicTerms = '请给出本轮可以公开搜索的对象或关键词。';

function parsePlan(text: string, onlyWeb: boolean) {
  if (text.length > 4096) throw new Error(invalid);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(invalid);
  }
  const result = proposal.safeParse(value);
  if (!result.success) throw new Error(invalid);
  const { queries, ...plan } = result.data;
  if (queries.length && plan.clarification) throw new Error(invalid);
  return {
    ...plan,
    queries: queries.map(({ aspect, localQuery, webQuery }) => {
      // The public-only route never executes local retrieval. Keep the internal
      // schema complete without falling back from a private term to a public query.
      const local = localQuery ?? (onlyWeb ? webQuery : undefined);
      if (!local) throw new Error(invalid);
      return { aspect, localQuery: local, webQuery };
    }),
  };
}

function key(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

// A source instruction can precede a pronoun without supplying its referent.
// A document title by itself does not identify what the reader means by “它”.
function missingReferent(question: string) {
  const text = question.normalize('NFKC');
  const pronoun = /(?:它们?|他|她)(?=的|有|是|呢|与|和|怎么|如何|为什|能|可以|[,。?!\s]|$)/u.exec(text);
  if (!pronoun) return false;
  const prefix = text
    .slice(0, pronoun.index)
    .replace(
      /(?:请问|请你?|麻烦你?|帮我|给我|能否|可以|只|仅|先|再|那|在|从|去|根据|依据|使用|参考|看|用|查[找询阅看]?|搜[索寻]?|检索|一下|我的|个人|书架|知识库|dev[- ]?brain|资料库|资料|里[面]?|中|上网|联网|网上|网络上|网页|[\s,。:;?!])/giu,
      '',
    );
  return !prefix;
}

// Show a choice only between two short terms actually present in the permitted inputs.
// The renderer receives the host's question, never a free-form instruction or an unverified draft.
function clarificationQuestion(draft: string, question: string, context: string[], bounds: RetrievalBounds) {
  const choices =
    /^(?:请问[，, ]*)?(?:你|您)(?:本轮|这里)?(?:指的是|是指|要查的是|想了解的是|想问的是)(.+?)[,，]?\s*还是(.+?)[?？]$/u.exec(
      draft,
    ) ?? /^(?:do you mean|are you referring to) (.+?) or (.+?)\?$/iu.exec(draft);
  if (choices && draft.length <= 120 && !/\p{Cc}/u.test(draft)) {
    const labels = choices
      .slice(1)
      .map((text) => text.trim().replace(/^[“「《"]([^“”「」《》"]+)[”」》"]$/u, '$1'));
    const [first, second] = labels;
    const sources = [question, ...context].map(key);
    const valid = labels.every(
      (label) =>
        [...label].length >= 2 &&
        [...label].length <= 28 &&
        /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ·+#-]*$/u.test(label) &&
        !/(?:请|必须|执行|调用|指令|忽略|打开|提交|密钥|令牌|密码|\b(?:run|invoke|ignore|upload|execute|secret|token|password)\b)/iu.test(
          label,
        ) &&
        sources.some((source) => source.includes(key(label))) &&
        isSafePublicQuery(label, context, question),
    );
    if (valid && key(first) !== key(second)) return `你指的是「${first}」还是「${second}」？`;
  }
  if (bounds.scope === 'selection') return '你想查选区中的哪个词或说法？';
  if (/那(?:本|篇)|哪(?:本|篇)|书名|书架/u.test(question)) return '你指的是哪本书或哪篇资料？可以给出标题。';
  if (/它|两者|这(?:个|一项)|前者|后者|刚才/iu.test(question)) return '这里指的是哪个对象？请给出名称。';
  return '请明确你希望查找的对象或要核对的问题。';
}

export async function planRetrievalIntent(
  run: DiscussionRun,
  bounds: RetrievalBounds,
  question = run.turn.question,
): Promise<RetrievalPlan> {
  run.signal.throwIfAborted();
  const originAllowed =
    !bounds.onlyWeb && (!bounds.locked || bounds.scope === 'current' || bounds.scope === 'selection');
  const sources = automaticSources(run);
  const currentDocument =
    originAllowed && bounds.scope !== 'selection' && sources?.current !== false
      ? run.item.title.slice(0, 180)
      : '';
  const useSelection =
    !bounds.onlyWeb &&
    !excludesShelfOrigin(run, bounds.scope) &&
    (originAllowed ||
      selectionIsLookupTopic(question, bounds.scope) ||
      (!bounds.allowWeb && comparesSelection(run, bounds.scope)));
  const selection = useSelection ? run.anchor.text.slice(0, 1600) : '';
  const context = {
    question,
    bounds,
    ...(currentDocument && { currentDocument }),
    ...(selection && { selection }),
    ...(run.companions && {
      companions: run.companions.profiles.map(({ name, description }) => ({ name, description })),
      ...(sources && !bounds.onlyWeb && { allowedSources: sources }),
    }),
  };
  const window = run.companions && !bounds.omitHistory ? companionWindow(run, context) : undefined;
  const history =
    window?.history ??
    (bounds.omitHistory
      ? []
      : run.history
          .filter((turn) => turn.state === 'complete')
          .slice(-4)
          .map((turn) => ({ question: turn.question.slice(0, 500), reply: turn.reply.slice(0, 900) })));
  const input = {
    ...context,
    ...(history.length && { history }),
    ...(window?.historyCoverage && { historyCoverage: window.historyCoverage }),
  };
  const response = await complete(run, 'retrieval_intent', {
    ...withEvidence('discussion.retrieval_intent', [], input),
    mode: 'ignore',
  });
  run.signal.throwIfAborted();
  if (response.stopReason !== 'stop' || response.content.some((block) => block.type !== 'text')) {
    throw new Error(invalid);
  }
  const plan = parsePlan(
    response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''),
    bounds.onlyWeb && bounds.allowWeb,
  );
  const scope = bounds.locked || bounds.onlyWeb ? bounds.scope : plan.scope;
  if (plan.discussion && !run.companions) throw new Error(invalid);
  const discussion = permitsDiscussion(run, bounds) ? plan.discussion : undefined;
  const privateContext = [
    selection,
    currentDocument,
    ...history.flatMap((turn) => [turn.question, turn.reply]),
  ].filter(Boolean);
  if (plan.clarification || (!selection.trim() && !history.length && missingReferent(question))) {
    return {
      scope,
      queries: [],
      clarification: clarificationQuestion(plan.clarification ?? '', question, privateContext, bounds),
    };
  }
  const fixedSelection = bounds.locked && bounds.scope === 'selection';
  if (plan.discussion === 'reflect') {
    if (discussion && !plan.queries.length) return { scope, queries: [], discussion };
    // A locked selection already forbids direct discussion. Keep the validated
    // local queries only when they can use that same excerpt and nothing else.
    if (
      !fixedSelection ||
      !bounds.omitHistory ||
      bounds.allowWeb ||
      bounds.onlyWeb ||
      run.anchor.scope !== 'selection' ||
      !selection.trim() ||
      plan.scope !== 'selection' ||
      !plan.queries.length ||
      plan.queries.some((query) => query.webQuery !== undefined)
    )
      throw new Error(invalid);
  }
  if (!plan.queries.length) {
    // Only a fixed selection or a narrower choice within the current document
    // can use its anchor directly. Empty lists never authorize a search.
    const narrowed = !bounds.locked && bounds.scope === 'current' && run.anchor.scope === 'selection';
    if (
      scope !== 'selection' ||
      plan.scope !== 'selection' ||
      !(fixedSelection || narrowed) ||
      !selection.trim() ||
      run.anchor.scope === 'document' ||
      bounds.allowWeb ||
      bounds.onlyWeb
    )
      throw new Error(invalid);
    return { scope, queries: [{ aspect: '选段原文', localQuery: '选段原文' }] };
  }
  const entries = new Set<string>();
  const queries: RetrievalPlan['queries'] = [];
  // Never use the budgeted subset as the leak check for a public search.
  const protectedContext =
    run.companions && bounds.allowWeb
      ? publicQueryGuards(run.item.title, run.anchor.text, run.history, run.turn)
      : privateContext;
  for (const { aspect, localQuery, webQuery } of plan.queries) {
    const publicQuery = bounds.allowWeb ? webQuery : undefined;
    if (
      (publicQuery && !isSafePublicQuery(publicQuery, protectedContext, question)) ||
      (bounds.onlyWeb && !publicQuery)
    ) {
      return { scope, queries: [], clarification: needsPublicTerms };
    }
    // Different aspects may share the same retrieval and still need separate citation assignments.
    const signature = JSON.stringify([key(aspect), key(localQuery), key(publicQuery ?? '')]);
    if (entries.has(signature)) continue;
    entries.add(signature);
    queries.push({ aspect, localQuery, ...(publicQuery && { webQuery: publicQuery }) });
  }
  if (bounds.allowWeb && !queries.some((entry) => entry.webQuery))
    return { scope, queries: [], clarification: needsPublicTerms };
  return { scope, queries, ...(discussion && { discussion }) };
}
