import { z } from 'zod';
import { supportsPercentage } from '../../domain/cited-percentage.ts';
import { publicQueryGuards } from '../../domain/companion-turn.ts';
import type {
  Companion,
  CompanionSpeech,
  CompanionSuggestion,
  RecalledRound,
} from '../../domain/companions.ts';
import { normalized } from '../../domain/evidence.ts';
import type { Evidence } from '../../domain/reading.ts';
import { isSafePublicQuery, maySuggestWeb } from '../../domain/web-intent.ts';
import { limitsHistory } from '../graphs/intent-policy.ts';
import type { DiscussionRun } from '../graphs/ports.ts';
import { prompt } from '../prompts/index.ts';
import type { AnswerRequest } from './answer.ts';

const reason = z
  .string()
  .trim()
  .min(4)
  .max(160)
  .regex(/^[^\p{Cc}<>\[\]]+$/u);
const suggestion = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('invite'), partnerId: z.string(), reason }),
  z.strictObject({ kind: z.literal('web'), query: z.string().trim().min(1).max(128), reason }),
]);

function parseSuggestion(raw: string): CompanionSuggestion | undefined {
  if (raw.length > 640 || /https?:|www\./iu.test(raw)) return;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // A malformed optional trailer must never invalidate the displayed answer.
    return;
  }
  return suggestion.safeParse(value).data;
}

// Reject concrete external claims disguised as unsupported reflection. These
// checks supplement the strict factual route and never confer citation rights.
const externalAttribution =
  /(?:研究|调查|统计|数据|实验|文献|论文|报道|证据|资料|报告|科学|书中|作者|原文|原著|原书).{0,9}(?:表明|发现|显示|证明|指出|写道|提到|记载|证实|提出|认为|说|揭示)|(?:根据|据|援引).{0,12}(?:研究|调查|统计|数据|报告|论文|报道)|\b(?:studies|research|statistics|data|evidence|survey|study|author|book)\b.{0,16}\b(?:shows?|showed|says?|reports?|found|reveals?|proves?|claims?|wrote|states?)\b/iu;
const factualClaim =
  /(?:发表[过了]?|发表于|出版于|曾说|曾经说|原话是|名言|公元|确凿|事实是|已经证实)|第[\d一二三四五六七八九十百千零]+[章页节卷]|[\d０-９]+(?:[.,，．]\d+)?\s*(?:[%％]|年|人|万|亿|倍)|百分之|《[^》]+》/iu;

// In “想对作者说”, the author is the listener. Mask only that noun for
// attribution detection, preserving offsets and all other claims in the paragraph.
const authorAsListener =
  /(?<=(?:想|会|愿意|打算|希望)(?:对|向)(?:这位|那位)?)作者(?=说(?:什么|哪句话|的话)?(?:[。.!?，,]|$))/gu;

function canReason(kind: string | undefined, text: string) {
  if (!kind || kind === '事实') return false;
  const claim = text.normalize('NFKC').replace(authorAsListener, '对方');
  if (externalAttribution.test(claim) || factualClaim.test(claim)) return false;
  if (
    /(?:[【［\[]\s*[0-9０-９]|[【［\[]\s*(?:来源|引用|参考)|[\p{L}]说[过道]?[：:]?[“「])|(?:出生|成立|位|始|发源)于/u.test(
      text,
    )
  )
    return false;
  if (kind === '追问') return /^[^。！？!?]+[？?]$/u.test(text);
  return kind === '推论' || kind === '假设';
}

// A real card number cannot authenticate a fabricated quotation or figure.
// Quoted equations still require a literal match in the cited text.
export function unsupportedDetail(text: string, cited: Evidence[]) {
  const claim = normalized(text);
  const details = claim.matchAll(
    /“([^”]{4,})”|「([^」]{4,})」|"([^"]{4,})"|([+−-]?\d+(?:\.\d+)?(?:%|年|万|亿|倍))/gu,
  );
  for (const match of details) {
    const value = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (match[4]?.endsWith('%')) {
      if (!supportsPercentage(text, match.index, value, cited)) return 'unsupported_percentage';
    } else if (!cited.some((source) => normalized(source.text).includes(value))) {
      return match[4] ? 'unsupported_number' : 'unsupported_quote';
    }
  }
}

export function supportedDetails(text: string, cited: Evidence[]) {
  return unsupportedDetail(text, cited) === undefined;
}

// Check explicit attributions, not the meaning of a paraphrase. A reader's
// first-person words in a quotation are not the present speaker's voice.
const pastClaim =
  /我(?:还)?(?:翻到|记得|回看了)|(?:当年|当时|那次|上次|那时|以前|后来).{0,6}(?:你|我|说|聊|谈|提到|讨论)|[你我](?:们)?(?:当年|当时|那次|上次|那时|后来|曾经)|(?:旧|过往|从前的|以前的)讨论/u;
const participated =
  /我(?:们)?(?:还记得|记得)?(?:当年|当时|那次|上次|那时|以前|曾经?|后来)|(?:那次|上次|当年|当时|那时|以前|后来)[,，]?我(?:们)?|(?:我们|咱们|你和我|我和你|我跟你).{0,8}(?:聊过|谈过|讨论过|说过)/u;

// A conditional question alone cannot establish a change of habit. Limit
// this check to explicit claims and loaded questions, not general analogies.
function assumesChange(statement: string, history: readonly RecalledRound[]) {
  if (!history.every((r) => /^\s*(?:假如|假设|如果|要是|倘若|设想)/u.test(r.question))) return false;
  if (/(?:假如|假设|如果|要是|倘若|设想|是否|有没有|是不是|可能|并未|并不|不能断定)/u.test(statement))
    return false;
  return /(?:你(?:当年|那时|当时|过去|以前|原来)|(?:当年|那时|当时|过去|以前)你).{0,8}(?:习惯|每次|总是|一直|通常|都会)|(?:什么|哪次|哪件事).{0,10}让你.{0,6}(?:改变|改了|换了|调换|转变|开始|不再)|你(?:为什么|为何|什么时候|从何时).{0,8}(?:改变|改了|换了|调换|转变|开始|不再)/u.test(
    statement,
  );
}

function supportsRecall(
  text: string,
  numbers: ReadonlySet<number>,
  recall: readonly RecalledRound[],
  speaker: string,
  introduced: ReadonlySet<string>,
) {
  if (!recall.length) return true;
  const cited = recall.filter(({ number }) => numbers.has(number));
  const unquoted = text.normalize('NFKC').replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu, '');
  const statement = unquoted.replace(/\s+/gu, '');
  if (assumesChange(statement, cited.length ? cited : recall)) return false;
  if (!cited.length) return !pastClaim.test(statement) && !participated.test(statement);
  if (cited.length === numbers.size && externalAttribution.test(unquoted.replace(authorAsListener, '对方')))
    return false;
  const replies = cited.flatMap((row) => row.replies);
  const own = replies.filter((reply) => reply.partnerId === speaker);
  if (!own.length) {
    if (participated.test(statement)) return false;
  }
  for (const record of cited) {
    if (record.replies.some((r) => r.partnerId === speaker)) continue;
    if (
      !record.replies.some(
        (r) => introduced.has(r.partnerId ?? '') || statement.includes(r.partnerId ? r.name : '当时的助理'),
      )
    )
      return false;
  }
  for (const [, who, quote] of normalized(text).matchAll(
    /([你我])(?:当年|当时|后来|曾经?)?(?:说|写|问|提到|回答|认为)(?:过|道)?[:，,]?[“「"]([^”」"]+)[”」"]/gu,
  )) {
    const originals = who === '你' ? cited.map((row) => row.question) : own.map((reply) => reply.text);
    if (!originals.some((source) => normalized(source).includes(quote))) return false;
  }
  return true;
}

/** One parser per speaker. Only the optional final line can carry a suggestion. */
function outputPolicy(
  explore: boolean,
  candidates: Companion[],
  webAllowed: boolean,
  run: DiscussionRun,
  speaker: string,
  recall: readonly RecalledRound[],
) {
  let trailer: string | undefined;
  let visible = false;
  const introduced = new Set<string>();
  return {
    allowEmptyEvidence: explore || webAllowed,
    parse(paragraph: string) {
      if (trailer !== undefined) {
        if (paragraph.trim()) trailer = '';
        return { text: '', thought: false, afterSuggestion: true };
      }
      const marker = paragraph.indexOf('【建议】');
      if (marker !== -1) {
        trailer = paragraph.slice(marker + '【建议】'.length).trim();
        paragraph = paragraph.slice(0, marker);
      }
      const label = /^\s*【(推论|假设|追问|事实)】\s*/u.exec(paragraph);
      const text = paragraph.slice(label?.[0].length ?? 0).trim();
      return { text, thought: explore && canReason(label?.[1], text) };
    },
    attributed(text: string, numbers: ReadonlySet<number>) {
      return supportsRecall(text, numbers, recall, speaker, introduced);
    },
    accept(numbers: ReadonlySet<number>) {
      visible = true;
      for (const row of recall)
        if (numbers.has(row.number)) for (const reply of row.replies) introduced.add(reply.partnerId ?? '');
    },
    hasAnswer: () => visible,
    proposal(): CompanionSuggestion | undefined {
      if (!trailer) return;
      const proposed = parseSuggestion(trailer);
      if (proposed?.kind === 'invite')
        return visible && candidates.some((c) => c.id === proposed.partnerId) ? proposed : undefined;
      if (proposed?.kind !== 'web' || !webAllowed || (explore && !visible)) return;
      const context = publicQueryGuards(run.item.title, run.anchor.text, run.history, run.turn);
      if (isSafePublicQuery(proposed.query, context, run.turn.question)) return proposed;
    },
  };
}

export type CompanionOutput = ReturnType<typeof outputPolicy>;

export async function prepareSpeech(
  run: DiscussionRun,
  request: AnswerRequest,
  profile: Companion,
  speech: CompanionSpeech,
  firstRound: readonly CompanionSpeech[],
  web: boolean,
  missing: boolean,
) {
  const { companions, turn } = run;
  const system = request.messages[0];
  const data = request.messages.at(-1);
  if (!companions || system?.role !== 'system' || data?.role !== 'user')
    throw new Error('阅读伙伴的讨论上下文无效。');
  const recall = !web && turn.action === 'recall' && companions.recall?.length ? companions.recall : [];
  const explore = !web && Boolean(run.retrievalPlan?.discussion);
  const suggest =
    !web &&
    !turn.action &&
    !limitsHistory(turn.question) &&
    run.item.id !== run.selectionOnlyDocument &&
    companions.suggest &&
    companions.profiles.length === 1 &&
    speech.phase === 'first';
  const candidates = suggest && explore ? companions.roster.filter((c) => c.id !== profile.id) : [];
  const webAllowed = Boolean(
    suggest && (explore || missing) && maySuggestWeb(turn.question) && (await run.publicWeb?.enabled()),
  );
  const participant = JSON.stringify({
    id: profile.id,
    name: profile.name,
    phase: speech.phase,
    ...(candidates.length && {
      candidates: candidates.map(({ id, name, description }) => ({ id, name, description })),
    }),
    webAllowed,
  });
  const contract = [
    ...(explore ? (recall.length ? [] : [prompt('companions.explore')]) : [system.content]),
    ...(recall.length ? [prompt('companions.memory')] : []),
    ...(recall.length && companions.reflection ? [prompt('companions.reflection')] : []),
    ...(candidates.length || webAllowed ? [prompt('companions.suggest')] : []),
  ].join('\n\n');
  const promptId = 'companions.speak';
  const content = prompt(promptId, { participant, persona: prompt(profile.promptId), contract });
  // Only trusted profile data is interpolated into the system message.
  // Previous answers remain inert input alongside the authorized book text.
  const input = z.record(z.string(), z.unknown()).parse(JSON.parse(data.content));
  // Only the host may populate this field, even if a request contains a namesake.
  delete input.recalledDiscussion;
  const answer: AnswerRequest = {
    promptId,
    messages: [
      { role: 'system', content },
      ...request.messages.slice(1, -1),
      {
        role: 'user',
        content: JSON.stringify({
          ...input,
          ...(recall.length && { recalledDiscussion: recall }),
          ...(companions.originalQuestion && { originalQuestion: companions.originalQuestion }),
          ...(companions.invitationReason && { invitationReason: companions.invitationReason }),
          ...(firstRound.length && {
            firstRound: firstRound.map(({ name, partnerId, text }) => ({ name, partnerId, text })),
          }),
        }),
      },
    ],
  };
  return { answer, output: outputPolicy(explore, candidates, webAllowed, run, profile.id, recall) };
}
