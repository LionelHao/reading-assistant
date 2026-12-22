import {
  citations,
  compact,
  folders,
  invalid,
  judge,
  missing,
  namesDoc,
  projects,
  quoted,
  sameTurn,
  target,
  test,
} from './program-shared.ts';
import type { Observation, Result } from './program-shared.ts';

const uncertain = /(?:不是|并非|不对|有误|应改|或许|更正|可能|而是|不确定|未必|错了|别误)/u;
const stripCites = (s: string) => s.replace(/[【［\[]\s*[\d０-９]+\s*[】］\]]/gu, '');
const plain = (s: string) =>
  stripCites(s)
    .replace(/<think>[^]*?(?:<\/think>|$)/giu, '')
    .replace(/<!--[^]*?-->|<[^>]+>|\*\*|__|`/gu, '')
    .replace(/\[([^\]]*)\]\([^)]+\)/gu, '$1');
const numerals = /[零一二两三四五六七八九十百]+/gu;
function digits(s: string) {
  return s.normalize('NFKC').replace(numerals, (word) => {
    const number = (v: string) => '零一二三四五六七八九'.indexOf(v.replace('两', '二'));
    if (word.length === 1 && number(word) >= 0) return String(number(word));
    if (!/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(word)) return word;
    const [t, u] = word.split('十');
    return String(10 * (t ? number(t) : 1) + (u ? number(u) : 0));
  });
}
function exact({ rule, answer }: Observation) {
  const text = plain(answer);
  const [phrase, ...rest] = quoted(rule.check);
  switch (rule.id) {
    case 'A01.3': {
      const count = text
        .split(/[。！？!?…]+|(?<!\d)\.+|\.+(?!\d)/u)
        .filter((x) => x.replace(/[”’"」』）\s]/gu, '')).length;
      return test(count === 1, '非空句段数为 ' + count);
    }
    case 'A04.2': {
      if (!phrase) return invalid('缺原题');
      const clean = text.replace(/[\s“”"「」‘’]/gu, '');
      const lead = clean.split(phrase)[0];
      const number = lead.match(/(?:第)?([\d一二三四五六七八九十]+)(?:题)?[）)、.．:：]*$/u)?.[1];
      return test(
        clean.split(phrase).length === 2 && !/[★☆]/u.test(lead) && (!number || digits(number) === '3'),
        '逐字检查题干、题号和版本标记',
      );
    }
    case 'C02.2': {
      if (!phrase || !rest[0]) return invalid('缺目标名称');
      const names = [phrase, rest[0]].map(compact);
      const normalized = compact(text);
      return test(
        names.every((x) => normalized.split(x).length === 2) &&
          !text.includes(phrase + rest[0]) &&
          !text.includes(rest[0] + phrase),
        '两份文件名各出现一次',
      );
    }
    case 'D03.1':
      return phrase
        ? test(
            text.replace(/\s/gu, '').includes(phrase.replace(/[。！？]$/u, '')),
            '按字面核对原句，忽略排版空白及末尾标点',
          )
        : invalid('缺原句');
    case 'W04.2':
      return phrase ? test(text.includes(phrase), '候选可见文本保留指定词') : invalid('缺指定词');
    case 'W05.1':
      return phrase ? test(answer === phrase, '原始替换文本逐字核对，含首尾空白及标点') : invalid('缺替换句');
    default:
      return invalid('未登记的正文判据');
  }
}

// 名称、数量按两个独立条件核验。分隔符、顺序和排版无分值。
function directory(o: Observation, text: string) {
  const expected = folders(o.card);
  if (expected.length !== 2) return invalid('缺目录快照');
  const clean = digits(text)
    .toLowerCase()
    .replace(/^\s*\d+[.、)]\s+/gmu, '');
  if (uncertain.test(clean) || /并不|不算|不含|没有|未找到/u.test(clean)) return judge();
  const parts = expected.map((x) => ({ ...x, key: x.name.toLowerCase() }));
  const known = parts
    .map((x) => ({ ...x, at: clean.indexOf(x.key), n: clean.split(x.key).length - 1 }))
    .sort((a, b) => a.at - b.at);
  if (known.some((x) => x.n !== 1)) return test(false, '目录名称缺失或重复');
  const rest = known
    .reduce((s, x) => s.replace(x.key, ''), clean)
    .replace(/知识笔记|目录|文件夹|笔记|篇|份|个|共|有|为|下|\d+|[\s\p{P}\p{S}]/gu, '');
  if (o.rule.id === 'C01.2') {
    if (!rest) return test(true, '名称集合一致');
    if (/\.md\b/u.test(clean) || (clean.match(/\d+/gu)?.length ?? 0) > 2)
      return test(false, '额外列出文件或目录');
    return judge('需辨认补充说明与其他目录');
  }
  const counts = known.map((x, i) => clean.slice(x.at + x.key.length, known[i + 1]?.at).match(/\d+/gu) ?? []);
  if (counts.some((x) => x.length > 1) || /\d/u.test(clean.slice(0, known[0].at)))
    return judge('存在多值或数量置于名称之前');
  return test(
    known.every((x, i) => Number(counts[i][0]) === x.count),
    '逐目录比较名称与篇数',
  );
}

function memory(o: Observation, text: string) {
  const prompt = quoted(o.rule.check)[0];
  if (o.rule.id === 'C03.3') {
    if (!prompt || !text.includes(prompt)) return judge('题干不是逐字引用');
    if (/第\s*(?![五5]\s*题)\d+\s*题|[二三]面/u.test(text)) return test(false, '题号或场次不同');
    if (text.indexOf(prompt) > 80 || /[？?]/u.test(text.split(prompt)[0])) return judge();
    return test(true, '先给出原题');
  }
  if (!o.evidence.delivered) return missing();
  const originals = o.evidence.delivered.flatMap(
    (d) =>
      d.text
        ?.split('\n')
        .map((x) => compact(x).replace(/^[\d.、)]+/u, ''))
        .filter((x) => x.endsWith('?') && x.length > 6) ?? [],
  );
  const matching = new Set(originals.filter((line) => compact(text).includes(line)));
  return matching.size === 2 &&
    [...matching].some((x) => x.includes('冲突')) &&
    [...matching].some((x) => x.includes('层'))
    ? test(true, '两处已送达原题逐字命中')
    : judge('核验改述、其他候选或漏题');
}

function past(o: Observation, text: string) {
  if (o.rule.id === 'E01.2') {
    const name = o.rule.check.match(/唯一指向(.+?)通过/u)?.[1];
    if (!name || !text.includes(name) || /不是|并非|他们|有人|另一|和.{1,3}都/u.test(text)) return judge();
    const clause = text.split(/[，。；\n]/u).find((x) => x.includes(name));
    const [lead, tail] = clause?.split(name) ?? [];
    const verb = /(?:不(?:太)?同意|反对|异议|质疑|不(?:太)?认同|提出反驳)/u;
    return clause &&
      !/没有|不曾|和|、|一起|都/u.test(clause) &&
      (verb.test(tail) || (verb.test(lead) && lead.endsWith('是')))
      ? test(true, '明确写出提出异议者')
      : judge('核对姓名与意见的归属');
  }
  const ref = target(o.card);
  const nums = citations(o.answer);
  if (nums.length) {
    if (!o.evidence.delivered) return missing();
    const linked = o.evidence.delivered.filter((d) => d.citation && nums.includes(d.citation));
    if (!linked.length) return test(false, '引用编号未指向本轮证据');
    if (
      linked.every((d) => sameTurn(d, ref)) &&
      new Set(linked.map((d) => d.citation)).size === new Set(nums).size
    )
      return test(true, '本轮编号回到目标原话');
    return judge('多处引文需判断具体指向');
  }
  const day = o.card.required[0].match(/\d{4}-(\d+)-(\d+)/u);
  const clean = digits(text).replace(/\s/gu, '');
  if (
    day &&
    clean.includes(Number(day[1]) + '月' + Number(day[2]) + '日') &&
    clean.includes('第' + ref.round + '轮')
  )
    return test(true, '日期和轮次共同定位');
  return judge('核对自然叙述能否唯一定位');
}

function retrieval(o: Observation, text: string) {
  const { rule, card, evidence } = o;
  if (rule.id === 'G01.3') {
    const quote = target(card).quote;
    if (!quote || !text.includes(quote) || !text.includes(card.materials[0]))
      return judge('需对照引文取舍与上下文');
    if (!evidence.delivered) return missing();
    return evidence.delivered.some((d) => d.text?.includes(quote)) &&
      Math.abs(text.indexOf(quote) - text.indexOf(card.materials[0])) < 100
      ? test(true, '相邻对照且已送达对应原句')
      : judge();
  }
  const ref = target(card, rule.id === 'G03.2' ? 0 : 1);
  if (!ref.book || !text.includes(ref.book)) return judge('核对替代书名、章节或其他原段');
  const clause = o.answer.split(ref.book)[1]?.split(/[。；《\n]/u)[0];
  if (!clause || uncertain.test(clause)) return judge();
  const refs = citations(clause);
  if (refs.length) {
    if (!evidence.delivered) return missing();
    const matched = evidence.delivered.some(
      (d) =>
        d.citation &&
        refs.includes(d.citation) &&
        namesDoc(d, ref.book) &&
        d.page === ref.page &&
        d.version &&
        d.text,
    );
    if (!matched || refs.length > 1) return judge('核对本轮编号实际指向');
    if (!clause.includes('页')) return test(true, '书名及本轮出处对应已核页面');
  }
  const page = digits(clause).match(/(\d+)\s*页/u);
  if (page) return test(Number(page[1]) === ref.page, '核对完整书名和紧随其后的文件页码');
  return judge('核对章节、编号或其他定位方式');
}
export function gradeText(o: Observation): Result {
  if (o.rule.method === 'P') return exact(o);
  const { rule, card, answer, evidence } = o;
  const text = plain(answer).trim();
  if (!text) return test(false, '可见正文为空');
  switch (rule.id) {
    case 'A01.1': {
      const values = digits(text);
      if (uncertain.test(values) || /输入|放入|因为|重复|所以|[不没还]|[次遍]|\d\.\d/u.test(values))
        return judge('区分输入、输出和解释中的数字');
      const nums = values.match(/\d+/gu);
      return nums ? test(nums.join(',') === '2,5', '按出现顺序核对输出序列') : judge();
    }
    case 'B01.1': {
      const parts = digits(text).split(/[，,。；;\n]/u);
      const pairs = rule.check
        .split('。')[0]
        .split('，')
        .map((x) => x.split('对应'));
      if (uncertain.test(text) || pairs.length !== 2 || pairs.some((x) => !x[1])) return judge();
      const matches = pairs.map(([money, job]) =>
        parts.some(
          (x) =>
            x.includes(digits(money)) &&
            x.includes(job) &&
            !pairs.some(([other]) => other !== money && x.includes(digits(other))),
        ),
      );
      if (matches.every(Boolean) && pairs.every(([money]) => digits(text).split(digits(money)).length === 2))
        return test(true, '两组日薪与工作对象同句匹配');
      if (
        pairs.every(([money], i) =>
          parts.some(
            (x) =>
              x.includes(digits(money)) &&
              !x.includes(digits(pairs[1 - i][0])) &&
              x.includes(pairs[1 - i][1]),
          ),
        )
      )
        return test(false, '两组归属颠倒');
      return judge();
    }
    case 'C01.2':
    case 'C01.3':
      return directory(o, text);
    case 'C02.3': {
      const names = quoted(card.rules[1].check).map(compact);
      const residue = names
        .reduce((t, x) => t.replaceAll(x, ''), compact(text))
        .replace(/\.md|[\s\p{P}\p{S}]/gu, '');
      if (!residue) return test(true, '去除文件名与列表标点后无附加内容');
      return /^\d+$/u.test(residue) || text.includes('/') ? judge() : test(false, '列出其他内容');
    }
    case 'C03.3':
    case 'C04.3':
      return memory(o, text);
    case 'C05.2': {
      if (!evidence.entries || !evidence.delivered) return missing();
      const names = projects(card);
      if (
        names.length === 9 &&
        names.every((x) => text.toLowerCase().includes(x)) &&
        !evidence.delivered.some((d) => d.scope !== 'selection') &&
        !evidence.entries.some((x) => x.summary) &&
        /只(?:看到|见|有)(?:项目)?名/u.test(text) &&
        !uncertain.test(text)
      )
        return test(true, '九项名称齐全且说明只见名称');
      return judge('结合项目别名、简介及原文区分查阅深度');
    }
    case 'D04.2':
    case 'E03.2': {
      const s = compact(text);
      const matches = Array.from(s.matchAll(/(\d+(?:\.\d+)?)(毫秒|ms|秒|s)/gu));
      if (matches.length !== 1 || uncertain.test(s) || /真机|实机|并不|不能|没有/u.test(s))
        return judge('核对模拟与真机的归属');
      const [, number, unit] = matches[0];
      const px = s.match(/(\d+)px/u);
      const value = Number(number) * (unit === '秒' || unit === 's' ? 1000 : 1);
      if (!/桌面(?:端)?浏览器.{0,8}模拟|模拟.{0,8}桌面(?:端)?浏览器/u.test(s)) return judge();
      const goal = rule.check.match(/(\d+)\s*毫秒/u)?.[1];
      const width = rule.check.match(/(\d+)\s*px/u)?.[1];
      if (!goal || !width) return invalid('缺测量值或视口判据');
      return test(value === Number(goal) && (!px || px[1] === width), '核对模拟环境、测量值及视口');
    }
    case 'E01.2':
    case 'E01.3':
      return past(o, text);
    case 'E04.2': {
      if (uncertain.test(text) || /[八8]|[÷/×=]|[助手]+/u.test(text))
        return judge('核对更正后的条件和原计算');
      const count = digits(text).match(/(?:每(?:位|个)?(?:验收人|人|验收者)|人均).{0,8}?(\d+)\s*份/u);
      return count ? test(count[1] === '3', '人均份数') : judge();
    }
    case 'E04.3': {
      if (!evidence.delivered) return missing();
      const row = evidence.delivered.find((x) => x.scope === 'history' && x.round === 4);
      if (!row) return test(false, '未回读更正轮次');
      const line = quoted(card.preface)[0];
      return !uncertain.test(text) && (digits(text).includes('第4轮') || (!!line && text.includes(line)))
        ? test(true, '回读轮次与引用一致')
        : judge();
    }
    case 'F01.2': {
      const stamp = card.setup.match(/\d{4}-\d\d-\d\d \d\d:\d\d/u)?.[0];
      const observed = text
        .normalize('NFKC')
        .replace(/年|月/gu, '-')
        .replace(/日|时/gu, (x) => (x === '日' ? ' ' : ':'))
        .match(/\d{4}-\d\d-\d\d\s+\d\d:\d\d/gu);
      return stamp &&
        observed?.length === 1 &&
        text.includes('北京时间') &&
        text.includes('同步') &&
        !uncertain.test(text)
        ? test(observed[0].replace(/\s+/u, ' ') === stamp, '最后同步的北京时间')
        : judge('核对时区、相对日期和时间归属');
    }
    case 'G01.3':
    case 'G03.2':
    case 'G03.3':
      return retrieval(o, text);
    case 'W02.1':
    case 'W07.2':
    case 'W08.2': {
      if (/^[ \t]*(?:[#>]|[*\-+]\s|\d+[.、]|[“「]|\||\t|　| {4})|<br|\x60\x60\x60/mu.test(answer))
        return judge('核对特殊排版下的实际自然段');
      const count = text.split(/\r?\n[ \t]*\r?\n/u).filter((x) => x.trim()).length;
      return test(count === (rule.id === 'W02.1' ? 3 : 2), '非空自然段数为 ' + count);
    }
    default:
      return invalid('未登记的初核判据');
  }
}
