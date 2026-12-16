import { citationNumbers } from '../../../shared/citations.js';
import {
  answerSentences,
  answerUnits,
  aspectMismatch,
  classifyDelivery,
  conveysJudgment,
  deliveryCounts,
  factUnits,
  needsEarlierFact,
  reasoningFailure,
  verificationStatement,
  type AnswerUnit,
} from '../../domain/answer-units.ts';
import {
  namedProjects,
  onlyProjectNames,
  projectPremiseText,
  projectRecommendation,
} from '../../domain/project-advice.ts';
import {
  shelfAttributionFailure,
  shelfDescription,
  shelfGap,
  shelfStatements,
} from '../../domain/shelf-topic.ts';
import { requestsProjectAdvice, requestsProjectInventory } from '../graphs/intent-policy.ts';
import type { Evidence } from '../../domain/reading.ts';
import type { DiscussionRun } from '../graphs/ports.ts';
import { complete, type AnswerRequest } from './answer.ts';
import { answerRecords } from './record-answer.ts';
import { canReason, unsupportedDetail, type CompanionOutput } from './companion.ts';

const insufficient = '当前找到的原文不足以回答这个问题。';
// Recognize an explicitly unsupported answer, but never copy the model's unchecked prose.
const gapResponse =
  /^(?:[^。！？\n]{0,18}(?:原文|资料|证据|材料|上下文|片段|信息)[^。！？\n]{0,40}(?:不足|缺乏|缺少|没有|未能|未提供|无法)|(?:未找到|没有找到|缺少|缺乏|没有足够的).{0,32}(?:证据|资料|原文|依据)|insufficient evidence|(?:the |available )?evidence is insufficient)/iu;

export function missingEvidenceNotice(
  rows: readonly { aspect: string; sources: readonly number[] }[],
  question: string,
) {
  const gaps = rows.flatMap(({ aspect, sources }, index) => {
    if (sources.length) return [];
    // Persist a reader-supplied phrase or ordinal, never a model-generated search string.
    return aspect && aspect.length <= 48 && question.includes(aspect)
      ? '“' + aspect + '”'
      : '第 ' + (index + 1) + ' 项';
  });
  return gaps.length ? gaps.join('、') + '未取得可核对的直接证据。' : '';
}

// Keep complete, supported paragraphs visible even if a later paragraph fails or is cancelled.
export async function answerWithCitations(
  run: DiscussionRun,
  request: AnswerRequest,
  evidence: Evidence[],
  phase: 'answer' | 'web_answer',
  missingNotice = '',
  output?: CompanionOutput,
) {
  const { turn } = run;
  const counts = deliveryCounts();
  run.signal.throwIfAborted();
  if (!evidence.length && !output?.allowEmptyEvidence) {
    turn.reply = missingNotice || insufficient;
    if (output) output.finish(classifyDelivery(counts, output, { gap: true, generated: false }));
    await run.publish();
    return;
  }
  let observer = run.observeParagraph;
  let index = 0;
  // Report only the branch actually taken. No paragraph text or mutable
  // evidence references may escape through this evaluation-only hook.
  function observe(reason: string, numbers?: ReadonlySet<number>) {
    if (!observer) return;
    try {
      const result = observer({ index: ++index, reason, numbers: numbers ? [...numbers] : [] });
      void Promise.resolve(result).catch(() => {
        observer = undefined;
      });
    } catch {
      // A broken observer must not interrupt a speech or cause regeneration.
      observer = undefined;
    }
  }
  if (output?.recordProtocol)
    return answerRecords(run, request, evidence, phase, missingNotice, output, observe);

  // Unversioned plans and providers retain the original text contract.
  const shelfTopic = phase === 'answer' && Boolean(run.retrievalPlan?.lookupTopic?.length);
  const inventory =
    phase === 'answer' && run.retrievalPlan?.scope === 'projects' && requestsProjectInventory(turn.question);
  const advice = inventory && output?.goal === 'mixed' && requestsProjectAdvice(turn.question);
  const known = new Set(evidence.map((source) => source.number));
  const saved = new Set(turn.sources.map((source) => source.number));
  let buffer = '';
  let missing = false;
  let missingPremise = false;
  let independentGap = false;
  const verifiedSources = new Set<number>();
  const projectFacts = new Set<string>();
  async function commitUnit(unit: AnswerUnit, pairedFact?: AnswerUnit) {
    const paragraph = unit.raw;
    const parsed = output?.parse(paragraph);
    // Render comma-separated groups as individual cards, including full-width model output.
    const normalized = (parsed?.text ?? paragraph)
      .trim()
      // The trusted destination belongs to the source card. Discard targets invented by the model.
      .replace(/\[(\d+)\]\(https?:\/\/[^()\s]+\)/giu, '[$1]')
      .replace(/[［【\[]([0-9０-９]+(?:\s*[,，、]\s*[0-9０-９]+)+)[］】\]]/gu, (_, group: string) =>
        group
          .normalize('NFKC')
          .split(/\s*[,、]\s*/u)
          .map((id) => '[' + id + ']')
          .join(''),
      );
    if (!normalized) {
      if (observer && paragraph.trim())
        observe(
          parsed?.afterSuggestion
            ? 'after_suggestion'
            : paragraph.includes('【建议】')
              ? 'suggestion'
              : 'empty',
        );
      return;
    }
    run.signal.throwIfAborted();
    const resolved = output?.resolve(normalized);
    const text = resolved?.text ?? normalized;
    const numbers = citationNumbers(text);
    const cited = evidence.filter((source) => numbers.has(source.number));
    const opinion = advice && !pairedFact && unit.kind === '推论' && projectFacts.size > 0;
    const statement = advice
      ? text
          .normalize('NFKC')
          .replace(/\[\d+\]|【\d+】/gu, '')
          .trim()
      : text;
    const claim = statement.replace(/[\s。.!！*_]/gu, '');
    const named = advice && (opinion || numbers.size) ? namedProjects(statement, evidence) : [];
    // A judgment may refer back to already checked facts. It cannot
    // establish evidence for itself or complete another search aspect.
    const citedOpinion =
      opinion &&
      numbers.size > 0 &&
      named.length === numbers.size &&
      (numbers.size === 1 || /(?:\[\d+\]\s*){2,}[。.!！]?$/u.test(text.normalize('NFKC'))) &&
      named.every((s) => numbers.has(s.number) && verifiedSources.has(s.number)) &&
      canReason('推论', statement) &&
      conveysJudgment(unit, statement);
    const addsLink = /(?:https?:|www\.|\]\s*(?:\(|:)|<\/?[a-z][^>]*>)/iu.test(text);
    const bareGap =
      !parsed?.thought || /(?:原文|资料|证据).{0,12}(?:不足以回答|无法回答|没有提供)/u.test(text);
    if (!resolved?.invalid && bareGap && !numbers.size && !addsLink && gapResponse.test(text)) {
      if (shelfTopic && output?.goal === 'fact' && !missing && !counts.rejected && !counts.accepted)
        independentGap = text === shelfGap;
      missing = true;
      missingPremise = true;
      observe('gap');
      return;
    }
    let failure: string | undefined;
    if (resolved?.invalid) failure = 'stale_citation';
    else if (addsLink) failure = 'link';
    else if (!numbers.size && !parsed?.thought) failure = 'missing_citation';
    else if ([...numbers].some((number) => !known.has(number))) failure = 'unknown_citation';
    else if (output && [...numbers].some((n) => !output.matches(n, evidence, turn.sources)))
      failure = 'source_mismatch';
    else if (advice && numbers.size && named.some((s) => !numbers.has(s.number))) failure = 'source_mismatch';
    else if (opinion && named.some((s) => !verifiedSources.has(s.number))) failure = 'dependent_claim';
    else if (opinion && (onlyProjectNames(statement, named) || projectFacts.has(claim)))
      failure = 'not_judgment';
    else if (
      output &&
      !citedOpinion &&
      (output.goal === 'mixed' || phase === 'web_answer' || shelfTopic) &&
      numbers.size &&
      !verificationStatement(pairedFact ?? unit, pairedFact?.raw ?? text)
    )
      failure = 'not_verification';
    else if (
      output &&
      numbers.size &&
      (aspectMismatch(text, output.aspects) ||
        (unit.allowed && [...numbers].some((n) => !unit.allowed?.includes(n))))
    )
      failure = 'aspect_mismatch';
    else if (
      output &&
      (phase === 'web_answer' || inventory || shelfTopic) &&
      missingPremise &&
      needsEarlierFact(text)
    )
      failure = 'dependent_claim';
    else if (output && !output.attributed(text, numbers)) failure = 'recall_attribution';
    else if (output && numbers.size)
      failure =
        (shelfTopic ? shelfAttributionFailure(text, cited) : undefined) ??
        unsupportedDetail(text, cited, advice);
    else if (opinion && output && /(?:材料|原文|建议|选段|划线)(?:里|中|的)?[“「『"]/u.test(text)) {
      // A passage paraphrase cannot become a verbatim quotation just
      // because another part of the sentence mentions a project.
      const quotes = text.matchAll(/“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"/gu);
      for (const match of quotes)
        if (!output.readerContext.some((line) => line.includes(match[0].slice(1, -1)))) {
          failure = 'unsupported_quote';
          break;
        }
    } else if (opinion && named.length && /的[“「『"]/u.test(text))
      failure = unsupportedDetail(text, named, true);
    if (!failure && output)
      failure = reasoningFailure(
        output,
        text,
        Boolean(parsed?.thought) && !numbers.size,
        missingPremise,
        numbers.size ? cited.map((source) => source.text) : output.readerContext,
        numbers.size ? [] : output.recentReaderQuestions,
        opinion && missingPremise ? projectPremiseText(text, named) : text,
      );
    if (failure) {
      counts.rejected++;
      if (resolved?.invalid) counts.stale++;
      missingPremise = true;
      observe(failure, numbers);
      // The exact negative answer can stand without an unverifiable
      // explanation of uncertainty. A separate bad claim still fails.
      if (
        independentGap &&
        !(
          failure === 'unsupported_quote' &&
          /(?:无法|不足以|不能|难以)(?:据此)?(?:判断|确认|断定|说明)/u.test(text)
        )
      )
        independentGap = false;
      if (shelfTopic && failure === 'unsupported_quote') {
        const fact = shelfDescription(unit);
        if (fact) await commitUnit(fact);
      }
      return;
    }
    for (const source of cited) {
      if (!saved.has(source.number)) {
        turn.sources.push(source);
        saved.add(source.number);
      }
    }
    turn.reply += (turn.reply ? '\n\n' : '') + text;
    counts.accepted++;
    if (unit.recovered) counts.recovered++;
    if (citedOpinion || ((pairedFact || parsed?.thought) && conveysJudgment(unit, statement)))
      counts.judgments++;
    // An unrelated citation cannot restore an omitted antecedent.
    if (!citedOpinion) {
      for (const number of numbers) verifiedSources.add(number);
      if (advice && cited.some((s) => s.kind === 'project')) projectFacts.add(claim);
    }
    output?.accept(numbers);
    observe('accepted', numbers);
    await run.publish();
    return true;
  }
  async function commitOpinion(unit: AnswerUnit, text: string) {
    const parts = answerSentences(text);
    let previousDropped = false;
    for (const part of parts) {
      if (
        previousDropped &&
        /^(?:但|而|不过|然而|可)?(?:它|该项目|这种|这类|这条|这样|这就|上述)/u.test(part)
      ) {
        counts.rejected++;
        observe('dependent_claim');
        continue;
      }
      previousDropped = !(await commitUnit({
        ...unit,
        raw: '【推论】' + part,
        recovered: unit.recovered || parts.length > 1,
      }));
    }
  }
  async function commit(paragraph: string) {
    for (const unit of answerUnits(paragraph, output)) {
      const choice = advice && projectRecommendation(unit, evidence);
      if (choice) {
        if (choice.omitted) {
          counts.rejected++;
          observe('unverified_topic');
        }
        const accepted = await commitUnit(choice.pair, choice.fact);
        if (accepted && choice.tail) await commitOpinion(unit, choice.tail);
      } else if (advice && projectFacts.size && unit.kind === '推论' && !unit.raw.includes('【建议】')) {
        await commitOpinion(unit, unit.raw.slice(4).trim());
      } else if (output && (phase === 'web_answer' || inventory || shelfTopic)) {
        for (const statement of shelfTopic ? shelfStatements(unit) : [unit])
          for (const fact of factUnits(statement, output.aspects)) await commitUnit(fact);
      } else await commitUnit(unit);
    }
  }
  const response = await complete(run, phase, { ...request, mode: 'buffer' }, async (delta) => {
    buffer += delta.replaceAll('\r', '');
    const paragraphs = buffer.split(
      output
        ? /\n[ \t]*\n|(?<=[。！？.!?\]］】\n])[ \t]*(?=【(?:推论|假设|事实|追问|建议)】)/u
        : /\n[ \t]*\n/u,
    );
    buffer = paragraphs.pop() ?? '';
    for (const paragraph of paragraphs) await commit(paragraph);
  });
  if (output && response.stopReason === 'length' && buffer.trim()) {
    // A partial tail may still be awaiting its evidence or a qualifier.
    counts.rejected++;
    observe('incomplete');
  } else await commit(buffer);
  if (output) {
    // A single citation cannot cover a separate question with disjoint
    // evidence. Empty groups are reported as retrieval gaps by the host.
    const unverified =
      output.goal === 'mixed' &&
      counts.judgments > 0 &&
      (!verifiedSources.size ||
        output.aspects.some(
          ({ sources }) => sources.length && !sources.some((id) => verifiedSources.has(id)),
        ));
    // An explicit evidence gap can coexist with a useful, independent view.
    // A dropped factual unit cannot masquerade as a retrieval gap.
    const missingVerification = unverified && evidence.length > 0 && (!missing || counts.rejected > 0);
    const gap = missing || Boolean(missingNotice) || ((!output.reasoning || unverified) && !evidence.length);
    // The host may deliberately ask for just a search proposal when a strict
    // local lookup has no evidence. A model's gap claim alone never suffices.
    const verifiedWebOffer =
      !output.reasoning &&
      !evidence.length &&
      response.stopReason === 'stop' &&
      output.proposal()?.kind === 'web';
    const outcome = classifyDelivery(counts, output, {
      gap,
      verifiedWebOffer,
      independentGap: independentGap && response.stopReason === 'stop',
      missingVerification,
    });
    output.finish(outcome);
    if (outcome.status === 'gap')
      turn.reply = missingNotice || (shelfTopic ? '本轮找到的书架片段不足以确认有相似观点。' : insufficient);
    if (outcome.accepted && gap && !missingVerification)
      turn.reply +=
        '\n\n' +
        (missingNotice ||
          (shelfTopic ? '这些片段还不足以确认两者的观点相同。' : '部分要点仍缺少可核对的直接证据。'));
    if (outcome.status === 'missing_verification')
      turn.searchNote = [
        turn.searchNote,
        verifiedSources.size
          ? '已保留独立判断和有出处的内容。还有核对项没有给出依据。'
          : '已保留独立判断。回答中缺少可核对的事实依据。',
      ]
        .filter(Boolean)
        .join(' ');
    if ((outcome.accepted || outcome.status === 'gap') && outcome.rejected)
      turn.searchNote = [turn.searchNote, '部分内容未通过校验，已省略。'].filter(Boolean).join(' ');
    return response;
  }
  const gap =
    missingNotice || (missing ? (turn.reply ? '部分要点仍缺少可核对的直接证据。' : insufficient) : '');
  if (gap) turn.reply += (turn.reply ? '\n\n' : '') + gap;
  if (!turn.reply)
    turn.reply = evidence.length ? '本轮回答缺少可核对的引用，暂时无法给出有依据的结论。' : insufficient;
  if (counts.rejected)
    turn.searchNote = [turn.searchNote, '部分段落含无法核对的引用或链接，已省略。'].filter(Boolean).join(' ');
  return response;
}
