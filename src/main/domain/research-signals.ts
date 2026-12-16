import type { Question, Review } from './reflection-records.ts';
import type {
  ResearchCandidate,
  ResearchEdition,
  ResearchFinding,
  ResearchMemory,
  ResearchProject,
} from './research.ts';

type Kind = ResearchCandidate['kind'];
const priority: Record<Kind, number> = {
  correction: 7,
  distinguish: 6,
  challenge: 5,
  gap: 4,
  boundary: 3,
  inspire: 2,
  support: 1,
};

// These bridges identify possible comparisons. They are never persisted as claims about the reader.
// Trying something is too common to serve as a topic by itself.
const action = /愿意试|敢试|试一试|试试看|试着|试了|尝试|试错|冒险/u;
const bridges = [
  /可逆|撤回|撤销|撤下|(?:随时|可以)删|反悔|退路|后路|回头路|重来|恢复.{0,4}(?:原|旧)|找回.{0,4}原|回到.{0,4}原|挽回|还原|复原|留底|备份|保留原|母带|停薪留职|回不去|无法.{0,3}复原/u,
  action,
  /不可挽回|后果|无法收回|伤害|承担|负责|责任|影响别人|无法.{0,8}忘掉|没法.{0,8}忘记/u,
  /排名|榜单|排行|打分|名次|积分榜|外界评价|他人评价|别人认可|外部激励|胜负心/u,
  /兴趣|内在动机|发自内心|内驱力|自我驱动/u,
  /公平|双重标准|一视同仁|平等|对己|对自己.{0,5}严|同一标准/u,
  /自主|决定权|选择权|做主|由谁决定|本人意愿|当事人.{0,3}意愿/u,
  /效率|节约时间|节省时间|省时|耗时|费时|时间成本/u,
  /独立判断|先听.{0,5}意见|先入为主|先看.{0,4}答案|标准答案|第一印象|展签|导读/u,
  /进步|进展|长进|成效|改善|提高|成果/u,
];
const general =
  /(?:自己|我[们的]?|一个|如果|可以|关于|以前|过去|当时|今天|现在|这次|后来|从前|已经|还是|问题|为什么|怎么|什么|选择|条件|时候|是否|影响|结果|有些|但是|因为|愿意|可能|读者|觉得|我们|应该|真正|决定|改变|开始|比较|认为|不同|当年|需要|知道|发现|所以|做出|事情|更正|一直|同意|不同意|观点|讨论|解释|答案|想法|没有|无法|能够|不能|原来|其实|只是|也是|不是|变化|在意|重要|的话|看法|清楚|越来越)/gu;
const normalize = (s: string) => s.normalize('NFKC').toLowerCase();
const key = (s: string) => normalize(s).replace(/[^\p{L}\p{N}]/gu, '');

function features(text: string) {
  const normalized = normalize(text);
  const terms = new Set<string>();
  for (const part of normalized.replace(general, ' ').match(/[\p{Script=Han}]+|[a-z]{4,}/gu) ?? []) {
    if (/^[a-z]/u.test(part)) terms.add(part);
    else for (let i = 1; i < part.length; i++) terms.add(part.slice(i - 1, i + 1));
  }
  const concepts = bridges.filter((pattern) => pattern.test(normalized));
  return { terms, concepts };
}

type Features = ReturnType<typeof features>;
function overlap(a: Features, b: Features) {
  let terms = 0;
  for (const term of a.terms) if (b.terms.has(term)) terms++;
  const shared = a.concepts.filter((c) => b.concepts.includes(c));
  return { concepts: shared.length, terms, matched: shared.some((c) => c !== action) || terms >= 2 };
}

const quotation = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|《[^》]*》|`[^`]*`/gu;
const uncertain =
  /假(?:如|设|使)|要是|万一|如果|设想|会不会|是不是|可能会|或许|比方说|比如说|据说|转述|小说中|书中|作者|主人公|主角|[他她你您人]说|之前说过|当年说过|前面提到|重述|[又再]说一遍|仍然认为|我还记得|还是那次|并没有改变|没有变化|从未改变|(?:现在|如今|这次|今天).{0,6}(?:仍然|依然|依旧|照旧|还是一样|仍旧|始终|照样)|我(?:的)?看法没变/u;
const attribution =
  /(?:当时|曾经|之前|刚才|上次|一度|也|曾|还)?(?:对我|跟我|向我)?(?:说(?!服)|觉得|认为|表示|判断|猜测|指出|提醒|提到|告诉我|问我|写道|看来|的(?:说法|解释|判断|看法|意思|观点)|:)/gu;
const speakerContext =
  /(?:^|@|按|依|照|据|在|听|听到|听见|读到|看到|想起|记得|引用|刚才|当时|上次|昨天|今天|后来|之前|伙伴|助理)$/u;

// An alias can also be an ordinary word. Match a speaker, not every occurrence of their name.
function reported(sentence: string, names: readonly string[]) {
  const compact = sentence.replace(/\s+/gu, '');
  for (const marker of compact.matchAll(attribution)) {
    const subject = compact.slice(compact.lastIndexOf(',', marker.index - 1) + 1, marker.index);
    // “我今天觉得” or “我跟某某说” is the reader speaking, even with aliases 今天 or 某某.
    if (!subject || /^我(?!.*(?:听|读到|看到|记得|的伙伴))/u.test(subject)) continue;
    if (
      subject.endsWith('伙伴') ||
      names.some((name) => subject.endsWith(name) && speakerContext.test(subject.slice(0, -name.length)))
    )
      return true;
    // Even when old metadata is missing, “某某说我…” is not a first-person assertion.
    if (
      /说$/u.test(marker[0]) &&
      /^(?!换句|老实|这么|这样)@?[\p{L}\p{N}·]{1,16}$/u.test(subject) &&
      /^(?:过|道)?[,:]?我/u.test(compact.slice(marker.index + marker[0].length))
    )
      return true;
  }
  return false;
}

function readerWords(text: string, names: readonly string[]) {
  return normalize(text)
    .replace(quotation, ' ')
    .split(/(?<=[。!?;\n])|,(?=(?:但|可是|然而|不过)我(?:自己|本人))/u)
    .filter((sentence) => !reported(sentence, names))
    .join('')
    .trim();
}

const correction = /更正|纠正|改口|我.{0,6}(?:说错|想错|看错|记错|弄错|误会)|我收回|之前.{0,8}说反/u;
const transition =
  /(?:从前|曾经|过去|本来|以前|原来|起初|之前|当初|一直|一开始|先前)(.{1,96}?)(?:现在|这次|后来|如今|今天|转而|突然|直到|才敢|才愿意)(.{1,96})/u;
const negative =
  /不(?:敢|认为|同意|愿|接受|相信|能|肯|想|在意|会|再)|拒绝|放弃|从未|没(?:有|敢|想过)|害怕|担心|恐惧|反对|否认|犹豫/u;
function shift(text: string) {
  if (
    /我(?:现在|如今|这次|已经)?.{0,6}(?:不再|改变了?(?:主意|看法)|改为|转而|终于|才敢|开始相信)/u.test(text)
  )
    return true;
  const pair = transition.exec(text);
  return !!pair && negative.test(pair[1]) !== negative.test(pair[2]);
}
const contrast =
  /(?:明知|虽然|尽管|明明|本以为|即便|即使).{1,80}(?:却|仍|依然|还是|照样|也)|(?:也能|可以|不能|无法|没法|能够).{1,40}(?:却|仍然|但我|依然|可我|还是不)/u;
const distinction = /(?:与其|并?不是|并非).{1,60}(?:而是|只是)|区别在于|分开看|两回事|分别是/u;
const evidence =
  /尝试|试一试|选择|最终|最后|仍未|决定|放弃|同意|接受|拒绝|愿意|答应|不敢|才敢|因为|所以|坚持|辞职|才会|就算|终于|做了|投入|顾虑|在乎|在意|发现|相信|意识到|(?:(?:没|不|才|也|就)敢)|了(?:[。!,]|$)/u;

function assertion(text: string) {
  // A quoted question cannot be evidence that the reader has actually changed their mind.
  return (
    text
      .split(/(?<=[。!?\n])/u)
      // Keep the asserted premise before a separate question about its consequences.
      .map((sentence) => (sentence.endsWith('?') ? sentence.split(/,(?:但|可是|然而)/u, 1)[0] : sentence))
      .filter((sentence) => !sentence.endsWith('?') && !uncertain.test(sentence))
      .join(' ')
      .trim()
  );
}

function topic(edition: ResearchEdition | undefined, title: string) {
  const primary = features(edition?.hypothesis || title);
  const gap = features(edition?.gap ?? '');
  const other = features([edition?.alternative, edition?.challenge, edition?.followUp].join(' '));
  return { primary, gap, other, title: features(title) };
}

function classify(text: string, focus: ReturnType<typeof topic>) {
  if (!/我/u.test(text)) return;
  const tokens = features(text);
  const primary = overlap(focus.primary, tokens);
  const gap = overlap(focus.gap, tokens);
  const title = overlap(focus.title, tokens);
  const other = overlap(focus.other, tokens);
  const distinct = Math.max(primary.terms, title.terms, gap.terms);
  const concepts = Math.max(primary.concepts, title.concepts, gap.concepts);
  const targeted = primary.matched || gap.matched || title.matched;
  if (!targeted && !other.matched) return;
  const correct = correction.test(text);
  const changed = shift(text);
  const contrastive = contrast.test(text);
  const differentiates = distinction.test(text);
  if (!correct && !evidence.test(text) && !changed) return;
  let kind: Kind = 'support';
  if (!targeted) kind = 'inspire';
  else if (correct) kind = 'correction';
  else if (differentiates || changed) kind = 'distinguish';
  else if (contrastive) kind = 'challenge';
  else if (gap.matched) kind = 'gap';
  else if (/取决于|除非|仅限|只在|局限于|唯独|例外|前提/u.test(text)) kind = 'boundary';
  const specific = distinct >= 3 || concepts >= 2 || (concepts >= 1 && distinct >= 1);
  return {
    kind,
    tokens,
    specific,
    changed: correct || changed,
    score: Math.min(10, concepts * 2 + distinct),
  };
}

function citations(edition: ResearchEdition, review: Review) {
  if (review.state !== 'complete' || review.invalid.length) return [];
  const cited = review.sources.filter((s) => edition.citations.includes(s.number));
  return cited.length === edition.citations.length ? cited.map((s) => s.session) : [];
}

function active(project: ResearchProject, question: Question, reviews: Review[]) {
  if (
    project.questionId !== question.id ||
    question.invalid.length ||
    !['waiting', 'settled'].includes(project.status)
  )
    return;
  const edition = project.editions.at(-1);
  const byId = new Map(reviews.map((r) => [r.id, r]));
  const review = edition && byId.get(edition.reviewId);
  if (edition && (edition.questionVersion !== question.versions.length || !review)) return;
  const old = edition && review ? citations(edition, review) : question.sessions;
  if (edition && !old.length) return;
  const seen = new Set(question.sessions);
  const ids = new Set(project.editions.map((e) => e.reviewId));
  for (const r of reviews) if (ids.has(r.id)) for (const source of r.sources) seen.add(source.session);
  const latest = new Map(project.decisions.map((d) => [d.reviewId, d]));
  const protectedDirections = [];
  for (const item of project.editions) {
    const decision = latest.get(item.reviewId);
    if (!decision || decision.choice === 'accept') continue;
    if (item === edition && decision.choice === 'close') return;
    const source = byId.get(item.reviewId);
    if (!source || !citations(item, source).length) continue;
    protectedDirections.push({ decision, focus: features(item.hypothesis) });
  }
  const since = Date.parse(edition?.createdAt ?? project.createdAt);
  return { old, seen, protectedDirections, since, edition, focus: topic(edition, question.title) };
}

function later(date: string, than: string) {
  // Git locators often identify a day without a time of day. Equal days
  // cannot show that the observation came after the reader's decision.
  if (date.length === 10 && date <= than.slice(0, 10)) return false;
  return Date.parse(date) > Date.parse(than);
}

function warrantsReview(signal: ReturnType<typeof classify>, focus: Features) {
  return !!signal && signal.specific && signal.changed && overlap(focus, signal.tokens).matched;
}

function shortlist(
  project: ResearchProject,
  question: Question,
  reviews: Review[],
  memories: ResearchMemory[],
  daily: boolean,
  partnerNames: readonly string[],
) {
  const anchor = active(project, question, reviews);
  if (!anchor) return;
  const observations = new Set<string>();
  const names = partnerNames.map(normalize).filter(Boolean);
  const ranked: { candidate: ResearchCandidate; weight: number }[] = [];
  // Consider earlier and already used statements first, so copying one into a new discussion
  // or re-running a distillation cannot make the same event look like independent evidence.
  const sorted = [...memories].sort(
    (a, b) =>
      Number(anchor.seen.has(b.session)) - Number(anchor.seen.has(a.session)) ||
      Date.parse(a.date) - Date.parse(b.date),
  );
  for (const memory of sorted) {
    const { session, date } = memory;
    const text = assertion(readerWords(memory.text, names));
    const fingerprint = key(text);
    if (!fingerprint || observations.has(fingerprint)) continue;
    observations.add(fingerprint);
    const when = Date.parse(date);
    if (!(when > anchor.since) || anchor.seen.has(session)) continue;
    const signal = classify(text, anchor.focus);
    if (!signal) continue;
    const { kind, specific, changed, score, tokens } = signal;
    if (daily && (!specific || !(changed || kind === 'challenge' || kind === 'distinguish'))) continue;
    let revisit: string | undefined;
    let suppressed = false;
    for (const { decision, focus } of anchor.protectedDirections) {
      const current = decision.reviewId === anchor.edition?.reviewId;
      if (!current && !overlap(focus, tokens).matched) continue;
      if (decision.choice === 'close' || !later(date, decision.createdAt) || !warrantsReview(signal, focus)) {
        suppressed = true;
        break;
      }
      revisit = decision.reviewId;
    }
    if (suppressed) continue;
    const candidate: ResearchCandidate = {
      questionId: question.id,
      session,
      date,
      kind,
      ...(memory.round !== undefined && { round: memory.round }),
      ...(revisit && { revisit }),
    };
    ranked.push({ candidate, weight: priority[kind] * 12 + score });
  }
  ranked.sort(
    (a, b) =>
      b.weight - a.weight ||
      Date.parse(b.candidate.date) - Date.parse(a.candidate.date) ||
      a.candidate.session.localeCompare(b.candidate.session),
  );
  const seen = new Set<string>();
  const candidates = [];
  for (const { candidate } of ranked) {
    if (seen.has(candidate.session)) continue;
    seen.add(candidate.session);
    candidates.push(candidate);
  }
  return { candidates, old: anchor.old };
}

export function rankResearch(
  project: ResearchProject,
  question: Question,
  reviews: Review[],
  memories: ResearchMemory[],
  partnerNames: readonly string[] = [],
): ResearchCandidate[] {
  return shortlist(project, question, reviews, memories, false, partnerNames)?.candidates ?? [];
}

export function dailyResearch(
  project: ResearchProject,
  question: Question,
  reviews: Review[],
  memory: ResearchMemory,
  partnerNames: readonly string[] = [],
): string[] {
  const result = shortlist(project, question, reviews, [memory], true, partnerNames);
  if (!result?.candidates.length) return [];
  const reference = result.candidates[0].revisit;
  if (!reference) return [...new Set(result.old)].slice(0, 3);
  const prior = project.editions.find((e) => e.reviewId === reference);
  const review = reviews.find((r) => r.id === reference);
  return prior && review ? [...new Set(citations(prior, review))].slice(0, 3) : [];
}

// Review outputs do not receive prior hypotheses. Recheck the local decision
// history at the commit boundary, including unsolicited findings on manual runs.
export function allowFinding(
  project: ResearchProject,
  question: Question,
  reviews: Review[],
  finding: ResearchFinding,
  evidence: (ResearchMemory & { number: number })[],
  partnerNames: readonly string[] = [],
): boolean {
  if (
    project.questionId !== question.id ||
    question.invalid.length ||
    !['waiting', 'settled'].includes(project.status)
  )
    return false;
  const { citations: requested } = finding;
  const names = partnerNames.map(normalize).filter(Boolean);
  const observations = evidence.map((row) => ({ ...row, text: readerWords(row.text, names) }));
  const rows = observations.filter((row) => requested.includes(row.number));
  if (
    !requested.length ||
    rows.length !== requested.length ||
    new Set(rows.map((row) => row.number)).size !== requested.length
  )
    return false;
  const verdict = [
    finding.hypothesis,
    finding.progress,
    finding.alternative,
    finding.challenge,
    finding.gap,
    finding.followUp,
  ].join('。');
  if (
    /(?:你|读者).{0,8}(?:已经|显然|确实|的确|就是|肯定|终于|一定).{0,6}(?:改变|改口|转变|变了|接受了|认同了|不再)/u.test(
      verdict,
    )
  )
    return false;

  const prior = new Map(project.editions.map((item) => [item.reviewId, item]));
  const used = new Set<string>();
  const stale = new Set<string>();
  for (const review of reviews) {
    if (!prior.has(review.id)) continue;
    for (const id of review.invalid) stale.add(id);
    for (const source of review.sources) used.add(source.session);
  }
  if (rows.some((row) => stale.has(row.session) || !Number.isFinite(Date.parse(row.date)))) return false;
  const earlier = new Set(
    observations.filter((row) => used.has(row.session)).map((row) => key(assertion(row.text))),
  );
  const fresh = rows.filter(
    (row) => row.text && !used.has(row.session) && !earlier.has(key(assertion(row.text))),
  );
  if (!fresh.length) return false;

  const latest = new Map(project.decisions.map((d) => [d.reviewId, d]));
  const primary = features(finding.hypothesis);
  const identity = key(finding.hypothesis);
  for (const item of prior.values()) {
    if (key(item.hypothesis) === identity) return false;
    const decision = latest.get(item.reviewId);
    if (!decision || decision.choice === 'accept') continue;
    const focus = features(item.hypothesis);
    if (!overlap(focus, primary).matched && key(item.hypothesis) !== key(finding.alternative)) continue;
    if (decision.choice === 'close') return false;
    const review = reviews.find((r) => r.id === item.reviewId);
    if (!review || !citations(item, review).length) return false;
    const criteria = topic(item, question.title);
    if (
      !fresh.some(
        (row) =>
          later(row.date, decision.createdAt) &&
          warrantsReview(classify(assertion(row.text), criteria), focus),
      )
    )
      return false;
  }
  return true;
}
