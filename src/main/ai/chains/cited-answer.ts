import { citationNumbers } from '../../../shared/citations.js';
import type { Evidence } from '../../domain/reading.ts';
import type { DiscussionRun } from '../graphs/ports.ts';
import { complete, type AnswerRequest } from './answer.ts';
import { unsupportedDetail, type CompanionOutput } from './companion.ts';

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
  run.signal.throwIfAborted();
  if (!evidence.length && !output?.allowEmptyEvidence) {
    turn.reply = missingNotice || insufficient;
    await run.publish();
    return;
  }
  const known = new Set(evidence.map((source) => source.number));
  const saved = new Set(turn.sources.map((source) => source.number));
  let buffer = '';
  let omitted = false;
  let missing = false;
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
  async function commit(paragraph: string) {
    const parsed = output?.parse(paragraph);
    // Render comma-separated groups as individual cards, including full-width model output.
    const text = (parsed?.text ?? paragraph)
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
    if (!text) {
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
    const numbers = citationNumbers(text);
    const addsLink = /(?:https?:|www\.|\]\s*(?:\(|:)|<\/?[a-z][^>]*>)/iu.test(text);
    if (!parsed?.thought && !numbers.size && !addsLink && gapResponse.test(text)) {
      missing = true;
      observe('gap');
      return;
    }
    let failure: string | undefined;
    if (addsLink) failure = 'link';
    else if (!numbers.size && !parsed?.thought) failure = 'missing_citation';
    else if ([...numbers].some((number) => !known.has(number))) failure = 'unknown_citation';
    else if (output && !output.attributed(text, numbers)) failure = 'recall_attribution';
    else if (output && numbers.size)
      failure = unsupportedDetail(
        text,
        evidence.filter((s) => numbers.has(s.number)),
      );
    if (failure) {
      omitted = true;
      observe(failure, numbers);
      return;
    }
    for (const source of evidence) {
      if (numbers.has(source.number) && !saved.has(source.number)) {
        turn.sources.push(source);
        saved.add(source.number);
      }
    }
    turn.reply += (turn.reply ? '\n\n' : '') + text;
    output?.accept(numbers);
    observe('accepted', numbers);
    await run.publish();
  }
  const response = await complete(run, phase, { ...request, mode: 'buffer' }, async (delta) => {
    buffer += delta.replaceAll('\r', '');
    const paragraphs = buffer.split(
      output ? /\r?\n(?:[ \t]*\r?\n|(?=【(?:推论|假设|事实|追问|建议)】))/u : /\n[ \t]*\n/u,
    );
    buffer = paragraphs.pop() ?? '';
    for (const paragraph of paragraphs) await commit(paragraph);
  });
  await commit(buffer);
  const gap =
    missingNotice || (missing ? (turn.reply ? '部分要点仍缺少可核对的直接证据。' : insufficient) : '');
  if (gap) turn.reply += (turn.reply ? '\n\n' : '') + gap;
  if (!turn.reply)
    turn.reply = evidence.length ? '本轮回答缺少可核对的引用，暂时无法给出有依据的结论。' : insufficient;
  if (omitted)
    turn.searchNote = [turn.searchNote, '部分段落含无法核对的引用或链接，已省略。'].filter(Boolean).join(' ');
  return response;
}
