// Match whole quantities in the comparison copy. Matching substrings would
// let “12 小时” support “2 小时”. Keep units and the written precision intact.
const measure =
  /(?:[零〇一二两三四五六七八九十百千万]{1,12}|\d{1,12}(?:\.\d{1,6})?)分之(?:[零〇一二两三四五六七八九十百千万]{1,12}|\d{1,12})|一半|半数|[一二三四五六七八九十\d]成(?:半|[一二三四五六七八九\d])?(?!为|功|就|果|长|员|绩|语|本|分|立)|\d{1,12}\/\d{1,12}(?![\d=])|(?:[零〇一二两三四五六七八九十百千万]{1,12}|\d{1,12}(?:\.\d{1,6})?|半)(?:个半?|半)?(?:小时|分钟|秒钟?|钟头|刻钟|星期|天|周|月)/gu;

function plain(text: string) {
  return text.normalize('NFKC').replace(/[\s*_~`]/gu, '');
}

const digits = '零一二三四五六七八九';
function decimal(value: string) {
  const token = value.replace('两', '二');
  if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(token)) {
    const [hi, lo] = token.split('十');
    return String(10 * (hi ? digits.indexOf(hi) : 1) + (lo ? digits.indexOf(lo) : 0));
  }
  return token.length === 1 && digits.includes(token) ? String(digits.indexOf(token)) : token;
}

function key(value: string) {
  return value
    .replace('个', '')
    .replace('钟头', '小时')
    .replace(/[零一二两三四五六七八九十百千万]+/gu, decimal);
}

// Only add explicit, same-direction changes on one card. Matching a
// duration elsewhere in the source cannot validate a claimed total.
function combinedChange(prefix: string, amount: string, sources: readonly string[]) {
  const change = /(?:合计|共计|总共|一共)(节省|节约|省下|减少|少用|少花|增加|多用|多花)了?$/u.exec(prefix);
  const target = /^(\d+)(分钟|小时|秒)$/u.exec(amount);
  if (!change || !target) return;
  const decreasing = /^(?:节|省|减|少)/u.test(change[1]);
  const verb = decreasing
    ? /(?:少|节省|节约|省下|减少)(?:[\p{Script=Han}]{0,2})?$/u
    : /(?:多|增加)(?:[\p{Script=Han}]{0,2})?$/u;
  return sources.some((line) => {
    const source = plain(line);
    const spans = [...source.matchAll(measure)];
    if (spans.length < 2) return false;
    let sum = 0;
    for (const span of spans) {
      const value = /^(\d+)(分钟|小时|秒)$/u.exec(key(span[0]));
      const context =
        source
          .slice(Math.max(0, span.index - 16), span.index)
          .split(/[。!?;,]/u)
          .at(-1) ?? '';
      if (
        !value ||
        value[2] !== target[2] ||
        !verb.test(context) ||
        /没有|不|未|大约|可能|假如|如果|或者|合计|共计|总共|一共/u.test(context)
      )
        return false;
      sum += Number(value[1]);
    }
    return Number.isSafeInteger(sum) && sum === Number(target[1]);
  });
}

// Computed measures need a unique arithmetic interpretation on a single card.
// A corrected budget replaces its original value only when explicitly linked.
function timeDifference(claim: string, prefix: string, amount: string, sources: readonly string[]) {
  const direction = /(提前|推迟|余|差|合计|共计)$/u.exec(prefix)?.[1];
  if (!direction || !/^\d+分钟$/u.test(amount) || sources.length !== 1) return;
  const value = Number(amount.slice(0, -2));
  const source = plain(sources[0]);
  if (direction === '提前' || direction === '推迟') {
    const clocks = [...source.matchAll(/(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/gu)];
    const [before, after, correction] = clocks;
    if (!after || clocks.length > 3) return;
    if (!source.slice(0, before.index).endsWith('前') || !source.slice(0, after.index).endsWith('后')) return;
    if (correction && !/后[^。!?]{0,12}(?:应为|改为)$/u.test(source.slice(after.index, correction.index)))
      return false;
    const end = correction ?? after;
    const delta = (Number(end[1]) - Number(before[1])) * 60 + Number(end[2]) - Number(before[2]);
    return value > 0 && delta === (direction === '提前' ? -value : value);
  }
  const minutes = (text: string) => (text.match(measure) ?? []).map(key).filter((t) => t.endsWith('分钟'));
  const operands = minutes(source);
  const first = [...source.matchAll(measure)].find(([token]) => token.endsWith('分钟'));
  if (
    !first ||
    !/(?:可|空闲|总共|一共有|预算|时限|总时长)[^,。;!?]{0,10}$/u.test(source.slice(0, first.index))
  )
    return;
  if (
    operands.length === 5 &&
    operands[0] === operands[3] &&
    source.includes('由' + operands[0] + '改为' + operands[4])
  ) {
    operands[0] = operands[4];
    operands.length = 3;
  }
  if (operands.length !== 3) return;
  const [budget, left, right] = operands.map((t) => Number(t.slice(0, -2)));
  if (direction === '合计' || direction === '共计') return value === left + right;
  const stated = minutes(claim);
  if (stated.length !== 3) return;
  const expanded = stated[0] === amount && stated[1] === operands[1] && stated[2] === operands[2];
  const summed = stated[2] === amount && stated[1] === operands[0] && stated[0] === left + right + '分钟';
  return (expanded || summed) && budget - left - right === (direction === '余' ? value : -value);
}

const people = /(?<![第.\d])([零一二两三四五六七八九十百千万\d]{1,12})(人|户|位|名|个|本|件|项|份|张|组)/gu;
function counts(text: string) {
  return [...text.matchAll(people)].map((m) => ({
    value: Number(decimal(m[1])),
    unit: m[2],
    index: m.index,
  }));
}

// A reader may add a disjoint count to the selected sample. Only use an
// explicit increment from a reader message already visible in this request.
// A past assistant answer must never authenticate its own arithmetic.
function addedCount(reader: string, unit: string) {
  if (
    !/(?:不重|无重复|互不重叠)/u.test(reader) ||
    /(?:可能|未必|或许|不确定|不知|假设|如果|反对|不赞成|不同意|弃权|未决定|[?])/u.test(reader)
  )
    return;
  const additions = counts(reader).filter(
    (c) => c.unit === unit && /(?:另有|新增|增加|又有|追加)$/u.test(reader.slice(0, c.index)),
  );
  if (additions.length === 1) return additions[0].value;
}

function halfComparison(prefix: string, sources: readonly string[], recent: readonly string[]) {
  const op = /(超过|多于|少于|不足|占|等于)(?:全[\p{Script=Han}]{1,3}|总数|总量)?的?$/u.exec(prefix)?.[1];
  if (!op) return;
  const stated = counts(prefix);
  const total = stated[0];
  const part = stated.at(-1);
  if (stated.length < 2 || !part || part.unit !== total.unit || total.value <= 0 || part.value > total.value)
    return;
  const supported = sources.some((line) => {
    const candidates = counts(plain(line)).filter((c) => c.unit === total.unit);
    if (!candidates.some((c) => c.value === total.value)) return false;
    if (candidates.some((c) => c.value === part.value)) return true;
    const extra = addedCount(plain(recent.at(-1) ?? ''), total.unit);
    return extra !== undefined && candidates.some((c) => c.value + extra === part.value);
  });
  if (!supported) return false;
  if (op === '超过' || op === '多于') return part.value * 2 > total.value;
  if (op === '少于' || op === '不足') return part.value * 2 < total.value;
  return part.value * 2 === total.value;
}

// A hypothetical budget or proposed exercise is not evidence of the reader's
// past behaviour. Only the explicitly marked clause may introduce such a value.
const scenario =
  /(?:如果|假如|假设|设想|假定|倘若|要是|即使|哪怕|若|举例来说|比如|例如|不妨|我建议|可以先|试着|试算|我会先)[^,。;!?]{0,48}$/u;
const presupposes =
  /(?:既然|你(?:们)?(?:周末|每周|每天)?(?:的|那|这|总是|通常)|实际|往往|通常|多半|一般都)[^,。;!?]{0,24}$/u;

// “两天的结果相同” can enumerate dates. Check longer time spans when
// explicitly used as an interval, duration or recurring personal commitment.
function duration(value: string, prefix: string) {
  return (
    !/(?:星期|天|周|月)$/u.test(value) ||
    /(?:隔|相隔|间隔|每隔|持续|花|花费|耗时|用了|需要|长达|过去|经过|持续了|隔了|整整|每周|每月|每年|你那|你这|历时|坚持)(?:了|有|要|约|近|这|那)?$/u.test(
      prefix,
    )
  );
}

export function unsupportedQuantity(
  text: string,
  sources: readonly string[],
  thought: boolean,
  recent: readonly string[],
) {
  const claim = plain(text);
  let available: Set<string> | undefined;
  for (const match of claim.matchAll(measure)) {
    const prefix = claim.slice(Math.max(0, match.index - 64), match.index);
    if (!duration(match[0], prefix)) continue;
    if (thought && scenario.test(prefix) && !presupposes.test(prefix)) continue;
    available ??= new Set(sources.flatMap((source) => (plain(source).match(measure) ?? []).map(key)));
    const amount = key(match[0]);
    const computed =
      match[0] === '一半'
        ? halfComparison(prefix, sources, recent)
        : (combinedChange(prefix, amount, sources) ?? timeDifference(claim, prefix, amount, sources));
    if (!(computed ?? available.has(amount))) return true;
  }
  return false;
}
