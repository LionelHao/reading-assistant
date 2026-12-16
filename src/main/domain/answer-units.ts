import { unsupportedQuantity } from './reasoning-quantities.ts';
import { citationNumbers } from '../../shared/citations.js';

/** The model finished a request. Only the host can decide what was delivered. */
export interface SpeechOutcome {
  status: 'delivered' | 'partial' | 'gap' | 'blocked' | 'missing_judgment' | 'missing_verification' | 'empty';
  accepted: number;
  rejected: number;
  stale: number;
  recovered: number;
  judgments: number;
  generated: boolean;
}

export interface AnswerUnit {
  kind: '推论' | '假设' | '事实' | '追问' | 'unmarked';
  raw: string;
  recovered: boolean;
  explanation?: boolean;
  allowed?: readonly number[];
}

interface AnswerPolicy {
  reasoning: boolean;
  limited: boolean;
  requiresJudgment: boolean;
}

const stance =
  /^(?:我(?:个人)?(?:认同|赞同|同意|不同意|不认同|不赞同|反对|倾向|觉得|认为|更愿意|会先|会把|主张|不确定|怀疑|担心|更看重)|在我看来|我的(?:判断|看法|建议)是|I (?:would |think |agree |disagree |believe ))/iu;
const condition = /^(?:假如|如果|假设|倘若|要是|设想|即使|哪怕|若|If )/iu;
const attribution =
  /(?:资料|原文|作者|书中|书里|文献|论文|研究|数据显示|调研|调查|统计|报告|实测|据说|实验证明|历史上|证实|根据|上次|上一轮|之前提到|刚才说过|众所周知|study|research|according to)/iu;
const references = /[\[【［\]】］]|https?:|www\.|<\/?[a-z]|《|》|“[^”]*[。！？]|百分之|\d/iu;
const followsPremise =
  /(?:^(?:因此|故而|所以|可见|由此|这就|那就|那么|因而|据此|既然|这样看来|基于|根据|从这|这(?:也|就)?(?:说明|意味着|证明|表明|提示)|这正是|这也是)|(?:上述|以上|前述|该项|这些|这个|这组|这份|那些|那条|那个|这一|该)(?:前提|数据|结果|报告|资料|事实|研究|数字|证据|例子|发现)|(?:therefore|thus|hence|as a result|this (?:shows|means))\b)/iu;

// With a dropped antecedent, a demonstrative can refer to a missing list
// even where the sentence has no explicit causal connector.
const missingReference =
  /(?:前者|后者|两者|二者)|(?:上述|前述|以上|这|那)(?:[二两三四五六七八九十几0-9]+(?:个|种|类|条|项|点|组|份|套|位)|些(?:目的|目标|方向|选项|选择|做法|方案|方法|观点|条件|因素|标准|假设|问题|原因|说法))/u;

function dependsOnMissingPremise(text: string) {
  // Remove emphasis on the comparison copy only. Inspect complete sentences
  // so the second half of "如果…，那么…" is not treated as a new premise.
  const plain = text.normalize('NFKC').replace(/[*_\u0060~]/gu, '');
  return plain.split(/[。!?;\n]|[.]\s+/u).some((sentence) => {
    const start = sentence.replace(/^[\s#>+•\-“「"'(]+/u, '');
    const claim = start
      .replace(stance, '')
      .replace(/^我(?:个人)?(?:判断|推断|想|会|也)?/u, '')
      .replace(/^[\s,:、]+/u, '');
    return followsPremise.test(claim) || missingReference.test(claim);
  });
}

function marked(raw: string): AnswerUnit {
  const kind = /^【(推论|假设|事实|追问)】/u.exec(raw)?.[1];
  if (kind === '推论' || kind === '假设' || kind === '事实' || kind === '追问')
    return { kind, raw, recovered: false };
  return { kind: 'unmarked', raw, recovered: false };
}

function independent(text: string) {
  const value = text.normalize('NFKC');
  return !attribution.test(value) && !references.test(value) && !followsPremise.test(value);
}

// Recovery never removes a citation or mends a claim. A complete independent
// sentence may precede a separate, explicitly attributed statement. Keep each
// intact and send both through the same validation as ordinary tagged units.
export function answerUnits(raw: string, policy?: AnswerPolicy): AnswerUnit[] {
  const unit = marked(raw.trim());
  if (!policy?.reasoning || unit.kind === '事实' || unit.raw.includes('【建议】')) return [unit];
  const text = unit.kind === 'unmarked' ? unit.raw : unit.raw.slice(4).trim();
  if (unit.kind === '追问') {
    const split = /^([^。！？!?\n]+[？?])\s*([^？?\n]+)$/u.exec(text);
    if (!split || !independent(split[1])) return [unit];
    const tail = split[2];
    if (/^[\[【［〔]/u.test(tail)) return [unit];
    const explain =
      independent(tail) &&
      /^(?:这两|两者|这会|这能|这可能|这有助|也可以|我想|因为|也许|或许|如果|假如)/u.test(tail);
    return [
      { kind: '追问', raw: '【追问】' + split[1], recovered: true },
      explain ? { kind: '推论', raw: '【推论】' + tail, recovered: true, explanation: true } : marked(tail),
    ];
  }
  const boundary =
    /[。！]\s*(?=(?:而|另|但|不过|此外|可)?(?:资料|原文|研究|报告|书中|作者|据|调查|统计|实验))/u.exec(text);
  const prefix = boundary ? text.slice(0, boundary.index + 1) : text;
  const personal = stance.test(prefix);
  if (!independent(prefix) || (!personal && (unit.kind === 'unmarked' || !condition.test(prefix))))
    return [unit];
  if (!boundary && unit.kind !== 'unmarked') return [unit];
  const first: AnswerUnit = {
    kind: unit.kind === '假设' ? '假设' : '推论',
    raw: (unit.kind === '假设' ? '【假设】' : '【推论】') + prefix,
    recovered: true,
  };
  return boundary ? [first, marked('【事实】' + text.slice(prefix.length).trim())] : [first];
}

/** A rejected premise cannot support a visible conclusion merely because
 * the conclusion begins a fresh paragraph. An independent claim still can. */
export function reasoningFailure(
  policy: AnswerPolicy,
  text: string,
  thought: boolean,
  missingPremise: boolean,
  basis: readonly string[],
  readerQuestions: readonly string[],
  premiseText = text,
) {
  if (missingPremise && dependsOnMissingPremise(premiseText)) return 'dependent_claim';
  if (unsupportedQuantity(text, basis, thought, readerQuestions)) return 'unsupported_number';
  if (!policy.reasoning) return;
  if (
    thought &&
    policy.limited &&
    /(?:上次|上轮|上一轮|之前(?:我们|你|我)|我们(?:聊过|说过)|据说|资料库|网上|其他书)/u.test(text)
  )
    return 'outside_scope';
}

export function conveysJudgment(unit: AnswerUnit, text: string) {
  if (unit.explanation || (unit.kind !== '推论' && unit.kind !== '假设')) return false;
  // A final question does not invalidate a distinct preceding position.
  return text.split(/(?<=[。！？!?])|(?<=\.)\s+/u).some((part) => {
    const statement = part.trim();
    if (!statement || /[？?]$/u.test(statement)) return false;
    if (/^(?:你(?:的意思|是说|说|认为|提到|问|觉得)|读者(?:说|认为)|换言之|也就是说)/u.test(statement))
      return false;
    return (
      unit.kind === '推论' ||
      stance.test(statement) ||
      /(?:会|能|就|则|仍|却|也许|可能|未必|不一定|意味着|取决于|would|could|might)/iu.test(statement)
    );
  });
}

interface Aspect {
  aspect: string;
  sources: readonly number[];
}

function explicitAspect(text: string, aspects: readonly Aspect[]) {
  const start = text.replace(/^[\s,*#、-]+/u, '');
  const ordinal =
    /^(?:第\s*([一二三]|\d+)\s*(?:项|点|问)|(?:要点|问题)\s*([一二三]|\d+))\s*\**\s*[:、.]/u.exec(start);
  if (ordinal) {
    const token = ordinal[1] ?? ordinal[2];
    const index = Number(token) || '一二三'.indexOf(token) + 1;
    return aspects[index - 1]?.sources ?? [];
  }
  const label = /^([^:。！？\n]{1,64}?)\s*\**\s*:/u.exec(start);
  if (!label) return;
  const matching = aspects.filter(({ aspect }) => aspect.normalize('NFKC').trim() === label[1]);
  if (matching.length === 1) return matching[0].sources;
}

// A plain list number need not correspond to a search query. Only check
// explicit, unambiguous labels. Do not guess the topic of a free paraphrase.
export function aspectMismatch(text: string, aspects: readonly Aspect[]) {
  if (aspects.length < 2) return false;
  let allowed: readonly number[] | undefined;
  let cited = false;
  for (const part of text.normalize('NFKC').split(/(?<=[。！？\n;】\]])/u)) {
    const next = explicitAspect(part, aspects);
    if (next) {
      if (allowed && !cited) return true;
      allowed = next;
      cited = false;
    }
    if (!allowed) continue;
    for (const number of citationNumbers(part)) {
      if (!allowed.includes(number)) return true;
      cited = true;
    }
  }
  return Boolean(allowed && !cited);
}

export function deliveryCounts() {
  return { accepted: 0, rejected: 0, stale: 0, recovered: 0, judgments: 0 };
}

// A marker alone, a question to the reader, or a hypothetical cannot answer
// a request to verify a fact. Keep legacy unlabelled declarative citations.
export function verificationStatement(unit: AnswerUnit, text: string) {
  if (unit.kind !== '事实' && unit.kind !== 'unmarked') return false;
  const claim = text
    .normalize('NFKC')
    .replace(/\[\d+\]|【\d+】/gu, '')
    .replace(/^[\s*_~`#>+-]+/u, '');
  return (
    /[\p{L}\p{N}]/u.test(claim) &&
    !/[?]/u.test(claim) &&
    !condition.test(claim) &&
    !stance.test(claim) &&
    !/^(?:见|参见|参考|引用|依据|来源|出处|材料|证据|原文|如上|同上)[\s。.!:]*$/u.test(claim)
  );
}

export function classifyDelivery(
  counts: ReturnType<typeof deliveryCounts>,
  policy: AnswerPolicy,
  {
    gap,
    generated = true,
    verifiedWebOffer = false,
    independentGap = false,
    missingVerification = false,
  }: {
    gap: boolean;
    generated?: boolean;
    verifiedWebOffer?: boolean;
    independentGap?: boolean;
    missingVerification?: boolean;
  },
): SpeechOutcome {
  const { accepted, rejected, judgments } = counts;
  const result = (status: SpeechOutcome['status']): SpeechOutcome => ({ ...counts, generated, status });
  if (!accepted && rejected && !verifiedWebOffer && !(gap && independentGap)) return result('blocked');
  if (!accepted && !gap) return result('empty');
  if (policy.requiresJudgment && !judgments) return result('missing_judgment');
  if (missingVerification) return result('missing_verification');
  if (!accepted) return result('gap');
  return result(rejected || gap ? 'partial' : 'delivered');
}

export function needsEarlierFact(text: string) {
  return /^(?:[他她它](?:后来|也|还|的|在)|其[二三四五]|同一(?:篇|本|份)|据此|基于此|由此|这也|这点|上述|可见|所以|因此)/u.test(
    text.trim(),
  );
}

// Keep attached references with the preceding sentence. Never split
// quoted speech, a title, or a qualification inside parentheses.
const pairs = new Map([
  ['“', '”'],
  ['「', '」'],
  ['《', '》'],
  ['（', '）'],
  ['(', ')'],
  ['"', '"'],
  ['『', '』'],
]);
const closers = new Set(pairs.values());
const trailingRefs = /(?:\s*[\[［【〔](?:本轮|旧引)?[0-9０-９,，、\s]+[\]］】〕])+/uy;
export function answerSentences(raw: string, splitSemicolons = false) {
  const boundary = /[。；！？!?;]/u;
  const urls = /(?:https?:\/\/|www\.)[^\s。！？；]+/iuy;
  const stack: string[] = [];
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    // The entire URL must reach the link guard, including its query string.
    if (/[hHwW]/u.test(c)) {
      urls.lastIndex = i;
      if (urls.test(raw)) {
        i = urls.lastIndex - 1;
        continue;
      }
    }
    if (stack.at(-1) === c) {
      stack.pop();
      continue;
    }
    const closing = pairs.get(c);
    if (closing) stack.push(closing);
    else if (closers.has(c)) return [raw];
    if (stack.length || !boundary.test(c)) continue;
    // In a judgment a semicolon may connect a premise and its conclusion.
    // A completed citation closes that group before the next project.
    if (!splitSemicolons && /[；;]/u.test(c) && !/[\]］】]\s*$/u.test(raw.slice(start, i))) continue;
    trailingRefs.lastIndex = i + 1;
    const refs = trailingRefs.exec(raw);
    if (refs) {
      i += refs[0].length;
      if (raw[i + 1] === '。') i++;
    }
    parts.push(raw.slice(start, i + 1).trim());
    start = i + 1;
  }
  if (start < raw.length) parts.push(raw.slice(start).trim());
  if (stack.length || parts.length < 2) return [raw];
  return parts;
}

export function factUnits(unit: AnswerUnit, aspects: readonly Aspect[]): AnswerUnit[] {
  if ((unit.kind !== '事实' && unit.kind !== 'unmarked') || unit.raw.includes('【建议】')) return [unit];
  const raw = unit.kind === '事实' ? unit.raw.slice(4).trim() : unit.raw;
  const parts = answerSentences(raw, true);
  if (parts.length < 2) return [unit];
  // Older answers put a single citation after a claim and its explanation.
  // Validate the entire group atomically. Never copy that citation to a fragment.
  if (
    parts.slice(0, -1).every((part) => !/[\[［【〔]/u.test(part)) &&
    /(?:[\[［【](?:本轮)?[0-9０-９]+[\]］】]\s*)+[。.!！]?$/u.test(raw)
  )
    return [unit];
  // An explicit aspect can govern several sentences. Carry its constraints
  // forward until another named aspect begins, even after a rejected sentence.
  let allowed: readonly number[] | undefined;
  return parts.map((part) => {
    if (aspects.length > 1) allowed = explicitAspect(part.normalize('NFKC'), aspects) ?? allowed;
    return { ...unit, raw: part.replace(/；$/u, '。'), allowed };
  });
}
