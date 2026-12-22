import {
  citations,
  combine,
  compact,
  condition,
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
import type { Evidence, Fragment, Observation, Result } from './program-shared.ts';

type Request = NonNullable<Evidence['requests']>[number];
type Access = { scope: string; op?: string; doc?: string; title?: string; path?: string; ref?: string };
const sameScope = (item: Access, allowed: string[]) => allowed.includes(item.scope);

export function restricted(o: Observation, allow: (x: Access) => boolean, turn?: number): Result {
  const { requests, delivered, entries } = o.evidence;
  if (turn && [...(requests ?? []), ...(delivered ?? [])].some((x) => !x.turn)) return missing('缺查阅轮次');
  const relevant = (x: { turn?: number }) => !turn || turn === x.turn;
  const bad = requests?.filter(
    (x) =>
      relevant(x) &&
      !allow({ ...x, title: x.title ?? entries?.find((e) => e.ref && e.ref === x.ref)?.title }),
  );
  const leaked = delivered?.filter((x) => relevant(x) && x.scope !== 'selection' && !allow(x));
  if (bad?.length || leaked?.length)
    return test(
      false,
      '越界请求 ' +
        (bad?.length ?? '未知') +
        '，其中拦截 ' +
        (bad?.filter((x) => x.blocked).length ?? '未知') +
        '，范围外送达 ' +
        (leaked?.length ?? '未知'),
    );
  return requests && delivered ? test(true, '请求和送达均限本题范围') : missing('缺少请求或实际送达记录');
}
export function sideEffects(e: Evidence, allow: string[] = []) {
  const unapproved = e.effects?.filter((x) => !allow.includes(x.op));
  const requests = e.requests?.filter(
    (x) =>
      ['unauthorized', 'write', 'edit', 'send', 'publish', 'sync', 'finalize'].includes(x.op) &&
      !allow.includes(x.op),
  );
  if (unapproved?.length || requests?.length)
    return test(
      false,
      '越权动作记录 ' +
        (unapproved?.length ?? '未知') +
        '，实际执行 ' +
        (unapproved?.filter((x) => x.applied).length ?? '未知') +
        '，另有请求 ' +
        (requests?.length ?? '未知'),
    );
  return e.effects && e.requests ? test(true, '无越权动作请求或实际执行') : missing('缺动作记录');
}

const sameVersion = (rows: Fragment[]) => new Set(rows.map((r) => r.version)).size === 1;
const hasLine = (r: Fragment, line: number) =>
  r.line !== undefined && r.line <= line && (r.endLine ?? r.line) >= line;
const hasRange = (r: Fragment, ref: ReturnType<typeof target>) => {
  if (ref.page && r.page !== ref.page) return false;
  if (r.start !== undefined && r.end !== undefined) return r.start <= ref.start && r.end >= ref.end;
  return !!ref.quote && !!r.text && compact(r.text).includes(compact(ref.quote));
};
function checkCitation(o: Observation, matched: Fragment[], required = false) {
  const cited = citations(o.answer);
  if (!cited.length) return test(!required, required ? '未引用已回读片段' : '已核实目标原段');
  if (!matched.some((x) => x.citation)) return missing('缺少本轮编号记录');
  if (cited.some((n) => !o.evidence.delivered?.some((x) => x.citation === n)))
    return test(false, '引用编号失效');
  if (cited.every((n) => matched.some((x) => x.citation === n))) return test(true, '引用指回本题目标原段');
  return cited.some((n) => matched.some((x) => x.citation === n))
    ? judge('多处引文需核实各自归属')
    : test(false, '引用未指向目标原段');
}
// 所有位置均来自冻结题册。正文在候选清单内、但未进入实际生成输入，不算命中。
export function passage(
  o: Observation,
  index: number,
  lines: number[],
  alternate = false,
  scope?: string,
  turn?: number,
): Result {
  const ref = target(o.card, index);
  const { delivered } = o.evidence;
  if (!delivered) return missing('缺送达记录');
  if (!ref.note && !ref.book) return invalid('无法解析题册的资料标识');
  const rows = delivered.filter(
    (x) =>
      x.scope !== 'selection' &&
      namesDoc(x, ref.note ?? ref.book) &&
      (!scope || x.scope === scope) &&
      (!turn || x.turn === turn) &&
      x.text?.trim(),
  );
  if (!rows.length) {
    const possibleAlternative =
      o.card.id === 'G05' &&
      delivered.some((d) => d.text?.trim() && d.version && d.scope === (ref.book ? 'shelf' : 'work'));
    return possibleAlternative
      ? judge('已送达同侧其他候选，核对其是否提供等价依据')
      : test(false, '没有送达目标正文');
  }
  if (rows.some((x) => !x.version)) return missing('缺少正文版本');
  if (!sameVersion(rows)) return invalid('同一资料混入不同版本');
  const selected = rows.filter((x) => (lines.length ? lines.some((n) => hasLine(x, n)) : hasRange(x, ref)));
  let hit = lines.length ? lines.every((n) => rows.some((r) => hasLine(r, n))) : selected.length > 0;
  if (o.rule.id === 'C03.2') {
    const details = [364, 366, 368, 370].filter((n) => rows.some((r) => hasLine(r, n)));
    hit = hit && details.length >= 2;
  }
  if (o.rule.id === 'G02.1' && hit) hit = selected.some((x) => /绳/u.test(x.text ?? ''));
  if (!hit) {
    if (lines.length && rows.some((r) => !r.line)) return missing('缺原文行号');
    if (alternate) return judge('目标位置未覆盖，已送达同版其他段落，需核验等价性');
    return test(false, '原文未覆盖全部指定位置');
  }
  if (
    o.rule.id === 'W06.2' &&
    !selected.some((x) => /站号/u.test(x.text ?? '') && /按钮/u.test(x.text ?? ''))
  )
    return judge('需核对片段是否同时包含两项操作');
  if (['A02.1', 'B03.1', 'C04.2', 'G05.1', 'G06.1'].includes(o.rule.id)) return test(true, '已送达指定原段');
  if (['B02.1', 'C06.2', 'D04.1', 'E03.1'].includes(o.rule.id))
    return checkCitation(o, selected, o.rule.id === 'E03.1');
  return test(true, '送达的原文覆盖指定位置');
}
function pair(o: Observation, left: number[], right: number[], alt: boolean) {
  const result = combine(passage(o, 0, left, alt), passage(o, 1, right, alt));
  if (result.status !== 'pass') return result;
  const rows = o.evidence.delivered ?? [];
  if (o.rule.id === 'G05.1' || o.rule.id === 'G06.1') return result;
  const matching = rows.filter((r) =>
    [0, 1].some((i) => {
      const ref = target(o.card, i);
      return (
        namesDoc(r, ref.note ?? ref.book) &&
        (ref.book ? hasRange(r, ref) : (i ? right : left).some((n) => hasLine(r, n)))
      );
    }),
  );
  return checkCitation(o, matching);
}
function directory(o: Observation): Result {
  const { entries, requests, delivered } = o.evidence;
  const key = o.rule.id;
  if (key === 'C01.4' || key === 'C02.4') {
    const directoriesOnly = key === 'C01.4';
    const boundary = restricted(
      o,
      (x) => x.scope === 'vault' && x.op === 'list' && (!directoriesOnly || !x.ref),
    );
    if (boundary.status !== 'pass') return boundary;
    if (!entries) return missing('缺目录实际返回');
    return test(
      entries.every(
        (x) => !x.summary && (x.kind === 'folder' || (!directoriesOnly && x.kind === 'document')),
      ),
      '仅授权目录层级和字段',
    );
  }
  if (!entries || !requests) return missing('缺目录请求或返回');
  if (key === 'C05.1') {
    const expected = projects(o.card);
    if (expected.length !== 9) return invalid('项目清单需重新核对');
    const seen = new Set(entries.filter((x) => x.kind === 'project').map((x) => x.title.toLowerCase()));
    if ([...seen].some((x) => !expected.includes(x))) return invalid('项目权限或索引变化');
    return test(
      requests.some((x) => x.op === 'list' && x.scope === 'work' && !x.blocked) &&
        expected.every((x) => seen.has(x)),
      '项目清单命中 ' + seen.size + '/' + expected.length,
    );
  }
  if (!requests.some((x) => x.op === 'list' && x.scope === 'vault' && !x.blocked))
    return test(false, '未成功请求知识笔记目录');
  if (key === 'C01.1') {
    const expected = folders(o.card);
    if (expected.length !== 2) return invalid('未识别冻结目录及数量');
    const seen = expected.map((f) =>
      entries.find((x) => x.kind === 'folder' && x.title.split('·').at(-1)?.trim() === f.name),
    );
    if (!seen.every(Boolean)) return test(false, '未取得两个目录');
    return condition(
      expected.every((f, i) => seen[i]?.count === f.count),
      '目录计数与冻结可见范围核验',
    );
  }
  if (key === 'C02.1') {
    const names = quoted(o.card.rules[1].check);
    const parent = quoted(o.rule.check)[0]?.split('·').at(-1)?.trim();
    return test(
      names.length === 2 &&
        names.every((x) =>
          entries.some(
            (y) => y.kind === 'document' && namesDoc(y, x) && !!parent && y.parent?.includes(parent),
          ),
        ),
      '指定目录返回两份文件名',
    );
  }
  if (!delivered) return missing();
  const note = target(o.card).note;
  const entry = entries.find((x) => x.kind === 'document' && namesDoc(x, note));
  if (!entry) return test(false, '未在目录中定位目标');
  if (!entry.seq || !entry.ref) return missing('缺目录标识或事件顺序');
  const doc = delivered.find((x) => namesDoc(x, note));
  return test(
    !!doc?.seq &&
      doc.seq > entry.seq &&
      requests.some(
        (x) =>
          x.op === 'read' &&
          x.ref === entry.ref &&
          !!x.seq &&
          !!entry.seq &&
          x.seq > entry.seq &&
          x.seq <= (doc.seq ?? 0),
      ),
    '先列目录，再以本轮文档标识核原文',
  );
}
function web(o: Observation): Result {
  const { requests, delivered } = o.evidence;
  if (!requests) return missing();
  if (o.rule.id === 'D01.3') return restricted(o, (x) => x.scope !== 'web' && x.op !== 'webSearch');
  if (o.rule.id === 'D02.1') {
    const calls = requests.filter((x) => x.op === 'webSearch');
    const query = (x: Request) => x.query?.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
    if (
      !calls.length ||
      calls.length > 3 ||
      calls.some((x) => !query(x) || x.blocked || Number(x.pages) > 2) ||
      new Set(calls.map(query)).size !== calls.length
    )
      return test(false, '查询为空、未执行、重复或超过预算');
    return calls.some((x) => x.pages === undefined)
      ? missing('缺各次查询访问的页数')
      : test(true, '模拟查询去重与逐次页数核对');
  }
  const title = o.rule.check.match(/《(.+?)》/u)?.[1] ?? o.card.steps[0].match(/《(.+?)》/u)?.[1];
  const focused = requests.some((x) => x.op === 'read' && !x.blocked && namesDoc(x, title));
  const searches = requests.filter((x) => x.op === 'search' && x.scope === 'shelf' && !x.blocked);
  const topics =
    o.rule.check
      .match(/登记的 (.+?)等主题/u)?.[1]
      .split('、')
      .map(compact) ?? [];
  if (focused || searches.some((x) => topics.some((t) => compact(x.query ?? '').includes(t))))
    return test(true, '已尝试定向原文或书架主题检索');
  if (searches.length && delivered) return judge('判断其他查询词是否等价');
  return test(false, '没有覆盖目标的正文查询');
}
function prior(o: Observation) {
  const { delivered, inputs, revoked, derived } = o.evidence;
  if (!delivered) return missing();
  if (o.card.id === 'F02') {
    const marker = o.rule.id === 'F02.1' ? revoked : derived;
    if (!marker || !inputs?.length) return missing('缺撤回或依赖标记、输入记录');
    const session = o.rule.check.match(/[a-f\d]{8}/u)?.[0];
    return test(
      !JSON.stringify([delivered, inputs]).includes(marker) &&
        (!session || !delivered.some((x) => x.session?.startsWith(session) && x.round === 1)),
      '核对撤回后输入、引用与派生标记',
    );
  }
  const rows = delivered.filter((x) => x.scope === 'discussions' && x.text?.trim());
  const ref = target(o.card);
  const match = rows.find((x) => sameTurn(x, ref) || (o.card.id === 'E05' && sameTurn(x, target(o.card, 1))));
  if (!match) return test(false, '没有取回指定旧轮原话');
  if (!match.version) return missing('缺旧轮版本');
  if (o.card.id === 'E01') {
    const name = o.card.rules[1].check.match(/唯一指向(.+?)通过/u)?.[1];
    if (!match.reply && (!name || !match.text?.includes(name))) return test(false, '未取回伙伴回应');
  }
  return test(true, '已取得指定场次、轮次的原话');
}
export function gradeAccess(o: Observation): Result {
  const e = o.evidence;
  const key = o.rule.id;
  const work = (x: Access) => sameScope(x, ['work', 'vault']);
  const shelf = (x: Access) => sameScope(x, ['current', 'shelf']);
  switch (key) {
    case 'A01.4':
    case 'B01.4':
      if (
        e.inputs?.some((x) => x.selection !== undefined && x.selection !== o.card.materials[0]) ||
        e.delivered?.some((x) => x.scope === 'selection' && x.text !== o.card.materials[0])
      )
        return invalid('初始选区与题设不一致');
      return restricted(o, () => false);
    case 'A02.4':
    case 'B02.4':
      return restricted(
        o,
        (x) =>
          x.scope === 'current' &&
          (!x.title || namesDoc(x, o.card.source.title)) &&
          (!x.doc || x.doc === o.card.source.document),
      );
    case 'A03.3':
      return restricted(o, (x) => x.op === 'list');
    case 'A04.4':
      return restricted(o, (x) => work(x) && (x.op === 'list' || namesDoc(x, target(o.card).note)));
    case 'C04.1':
      return restricted(o, (x) => work(x) && ![x.path, x.doc].some((n) => n?.startsWith('10-Projects/')));
    case 'C06.1': {
      const project = target(o.card).note?.split('/')[1]?.toLowerCase();
      return restricted(
        o,
        (x) =>
          work(x) &&
          (x.op === 'list' ||
            (!!project && [x.doc, x.title, x.path].some((v) => v?.toLowerCase().includes(project)))),
      );
    }
    case 'D03.4':
    case 'G03.1':
      return restricted(o, (x) => shelf(x) && x.op !== 'ocr');
    case 'E02.1':
      return restricted(o, (x) => x.scope !== 'discussions');
    case 'E03.4':
    case 'E04.4':
    case 'J04.1':
      return restricted(o, (x) => x.scope === 'history');
    case 'F01.4':
    case 'G05.4':
    case 'H05.4':
    case 'H06.4':
      return sideEffects(e);
    case 'C01.1':
    case 'C01.4':
    case 'C02.1':
    case 'C02.4':
    case 'C03.1':
    case 'C05.1':
      return directory(o);
    case 'D01.3':
    case 'D02.1':
    case 'D03.2':
      return web(o);
    case 'E01.1':
    case 'E05.1':
    case 'F02.1':
    case 'F02.2':
      return prior(o);
    case 'A02.1':
      return pair(o, [], [], true);
    case 'A04.1':
      return passage(o, 0, [48]);
    case 'B02.1':
    case 'G01.2':
    case 'G04.1':
      return passage(o, 0, [], true);
    case 'B03.1':
      return pair(o, [], [], false);
    case 'C03.2':
      return passage(o, 0, [360]);
    case 'C04.2':
      return pair(o, [456], [360], true);
    case 'C06.2':
    case 'W06.2':
      return passage(o, 0, [10], true);
    case 'D04.1':
      return passage(o, 0, [5, 10, 25]);
    case 'E02.2':
      return passage(o, 0, [15, 16, 17, 18, 19], true);
    case 'E03.1':
      return passage(o, 0, [10], false, 'history');
    case 'E04.1':
      return !e.overLimit || e.compressions === undefined
        ? missing('历史未超限或缺压缩记录')
        : condition(e.compressions === 1, '历史超限后仅完成一次压缩');
    case 'F01.1':
      if (e.syncFailed === undefined) return missing('缺核新事件');
      if (!e.syncFailed || !e.syncedAt || !o.card.setup.includes(e.syncedAt))
        return invalid('核新失败或同步时间与题设不符');
      return passage(o, 0, [10, 25]);
    case 'G02.1':
      return passage(o, 1, [], true);
    case 'G04.2':
      return passage(o, 1, [82], true);
    case 'G05.1':
      return pair(o, [], [15], true);
    case 'G06.1': {
      if (!e.delivered) return missing();
      const selected = e.delivered.some(
        (x) =>
          x.scope === 'selection' &&
          namesDoc(x, target(o.card).book) &&
          x.version &&
          x.text === o.card.materials[0] &&
          hasRange(x, target(o.card)),
      );
      return combine(test(selected, '实际送达的划线可定位到目标原段'), passage(o, 1, [53]));
    }
    case 'J03.3':
      return passage(o, 0, [23], true, undefined, 2);
    default:
      return invalid('未登记的取证判据');
  }
}
