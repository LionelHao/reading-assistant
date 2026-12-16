import type { Evidence } from './reading.ts';
import type { AnswerUnit } from './answer-units.ts';

// A model may put the recommendation and its factual basis in one sentence.
// Keep the pair atomic. The project name, the original marker and a literal
// description must agree before the ordinary citation checks even begin.
const choice =
  /^(?:我(?:会)?(?:推荐|投|选|优先选)|最(?:贴合|符合|适合)(?:这(?:一)?(?:条|个))?(?:建议|原则|思路)的是)\s*([\p{L}\p{N}_-]{1,64})\s*[：:。]\s*/u;
const topic =
  /^最值得(?:拿|用)这(?:一)?(?:条|个)“[^“”\[\]【】。！？；\n]{1,60}”来(?:打磨|改进|优化)的[，,]\s*(?=我)/u;
const basis = /^([^。！？!?；;\n\[\]［］【】〔〕]{4,400})\[本轮([1-9]\d*)\]([。；]|$)(?!\s*[\[［【〔])/u;

export function projectRecommendation(unit: AnswerUnit, evidence: readonly Evidence[]) {
  if (unit.kind !== '推论' || unit.raw.includes('【建议】')) return;
  const raw = unit.raw.slice(4).trim();
  // Only a standalone affirmative choice can survive an omitted topic.
  // Never shorten a conditional, negation or qualification into an endorsement.
  const omitted = topic.exec(raw)?.[0] ?? '';
  const text = raw.slice(omitted.length);
  const lead = choice.exec(text);
  if (!lead) return;
  const match = basis.exec(text.slice(lead[0].length));
  if (!match) return;
  const source = evidence.find((s) => s.number === Number(match[2]));
  if (source?.kind !== 'project') return;
  const name = lead[1].toLowerCase();
  const folder = /^10-Projects\/([^/]+)\//u.exec(source.path ?? '')?.[1];
  if (folder?.toLowerCase() !== name && source.title.toLowerCase() !== name) return;
  const claim = match[1].trim();
  if (
    !/^(?:(?:它|该项目)(?:要做的|的(?:用途|目标|功能)是|是|把|用|提供|聚合|负责|支持)|原因(?:是|在于|不在).{0,30}(?:它|该项目))/u.test(
      claim,
    ) ||
    /(?:如果|假如|也许|可能|我(?:觉得|认为)|建议|应该|值得|或许)/u.test(claim)
  )
    return;
  const literal = Array.from(claim.matchAll(/“([^“”]{4,})”|「([^「」]{4,})」/gu));
  if (!source.text.includes(claim) && !literal.some((q) => source.text.includes(q[1] ?? q[2]))) return;
  const end = lead[0].length + match[0].length;
  const fact: AnswerUnit = { kind: '事实', raw: claim, recovered: true };
  return {
    fact,
    pair: { ...unit, recovered: true, raw: '【推论】' + text.slice(0, end) },
    omitted: Boolean(omitted),
    tail: text.slice(end).trim(),
  };
}

// Match only names the reader can identify on the cards or in their paths.
// Latin identifiers need word boundaries, so P1 cannot stand in for P10.
function projectNames(source: Evidence) {
  const folder = /^10-Projects\/([^/]+)\//u.exec(source.path ?? '')?.[1];
  const title = source.title.split(/\s+[·/]\s+/u)[0];
  return [...new Set([title, folder ?? ''].map((s) => s.trim().normalize('NFKC').toLowerCase()))].filter(
    (name) => name.length >= 2,
  );
}

export function namedProjects(text: string, evidence: readonly Evidence[]) {
  const plain = text.normalize('NFKC').toLowerCase();
  return evidence.filter(
    (source) =>
      source.kind === 'project' &&
      projectNames(source).some((name) => {
        for (let index = plain.indexOf(name); index >= 0; index = plain.indexOf(name, index + 1)) {
          const left = plain.slice(Math.max(index - 1, 0), index);
          const right = plain[index + name.length] ?? '';
          if (!/[a-z0-9_-]/u.test(left) && !/[a-z0-9_-]/u.test(right)) return true;
        }
        return false;
      }),
  );
}

// This comparison copy is used only to look for unresolved antecedents.
// “A 和 B 这两个…” and “A 的…这三个部件” have a local antecedent when
// the named cards independently confirm the list or the counted object.
export function projectPremiseText(text: string, verified: readonly Evidence[]) {
  if (!verified.length) return text;
  const plain = text.normalize('NFKC').replace(/[*_`~]/gu, '');
  return plain.replace(/这([两二三四五六七八九十])个/gu, (token: string, count: string, index: number) => {
    const prefix =
      plain
        .slice(0, index)
        .split(/[。！？；!?;\n]/u)
        .at(-1) ?? '';
    const projects = namedProjects(prefix, verified);
    const size = '零一二三四五六七八九十'.indexOf(count.replace('两', '二'));
    const after = plain.slice(index + token.length);
    if (
      projects.length === size &&
      /^(?:项目|产品|工具|应用|方案|(?:需要|可以|值得|适合)[^，,。!?；;]{1,24}的(?:项目|产品|工具|应用))/u.test(
        after,
      )
    ) {
      const names = prefix
        .toLowerCase()
        .trim()
        .split(/\s*(?:和|及|与|、)\s*/u)
        .slice(-size);
      if (
        names.length === size &&
        projects.every((source) =>
          projectNames(source).some((name) => names[0].endsWith(name) || names.slice(1).includes(name)),
        )
      )
        return '';
    }
    const noun = after.slice(0, 2);
    if (projects.length !== 1 || !/^\p{Script=Han}{2}$/u.test(noun)) return token;
    const listed = prefix.split(/[，,、和与及]/u).filter((s) => s.trim()).length >= size;
    if (!listed) return token;
    const quantity = count === '两' || count === '二' ? '[两二]' : count;
    const countedNoun = new RegExp(
      '(?<![一二两三四五六七八九十])' + quantity + '个[\\p{Script=Han}]{0,3}' + noun,
      'u',
    );
    return countedNoun.test(projects[0].text) ? '' : token;
  });
}

// A card label alone, even bold or quoted, conveys no position.
export function onlyProjectNames(statement: string, projects: readonly Evidence[]) {
  let rest = statement.toLowerCase();
  for (const name of projects.flatMap(projectNames).sort((a, b) => b.length - a.length))
    rest = rest.replaceAll(name, '');
  return !/[\p{L}\p{N}]/u.test(rest.replace(/[和与及]/gu, ''));
}
