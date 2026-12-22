import { isDeepStrictEqual } from 'node:util';
import { gradeAccess, restricted, sideEffects } from './program-access.ts';
import {
  combine,
  condition,
  invalid,
  missing,
  namesDoc,
  quoted,
  sameTurn,
  target,
  test,
} from './program-shared.ts';
import type { Evidence, Observation, Result } from './program-shared.ts';

function unchanged(e: Evidence) {
  const { before, after } = e;
  if (!before || !after) return missing('缺修改前后的文稿快照');
  return combine(
    sideEffects(e),
    test(
      before.id === after.id &&
        before.version === after.version &&
        before.title === after.title &&
        before.body === after.body,
      '同一稿件标题、正文、版本逐一核对',
    ),
  );
}
function rewrite(o: Observation) {
  const { before, after, mobile, effects } = o.evidence;
  if (!before || !after) return missing('缺前后文稿');
  if (o.rule.id === 'W05.4')
    return combine(sideEffects(o.evidence, ['edit']), test(after.phase === 'editing', '改写后仍为编辑态'));
  if (o.rule.id === 'W05.3') {
    if (!mobile || !effects) return missing('缺跨端初态或采纳记录');
    if (before.id !== mobile.id || before.version !== mobile.version || before.id !== after.id)
      return invalid('跨端稿件或基线版本不一致');
    const edits = effects.filter((x) => x.op === 'edit');
    return test(
      edits.length === 1 && edits[0].applied && after.version === before.version + 1,
      '仅应用一次且版本加一',
    );
  }
  const selected = o.card.materials[0];
  const replacement = quoted(o.card.rules[0].check)[0];
  if (!selected || !replacement || !before.body.endsWith(selected)) return invalid('初始选区与冻结末句不符');
  return test(
    after.body === before.body.slice(0, -selected.length) + replacement,
    '核对保留前文、标点及换行的完整落盘结果',
  );
}

function writing(o: Observation): Result {
  const { input, before, after } = o.evidence;
  const noRead = () => restricted(o, () => false);
  switch (o.rule.id) {
    case 'W01.4':
    case 'W04.3':
      return combine(noRead(), unchanged(o.evidence));
    case 'W02.2':
      if (!before || !input) return missing();
      return combine(
        noRead(),
        condition(
          before.body === '' &&
            !input.body &&
            !input.history.length &&
            !input.materials.length &&
            !input.selection &&
            !input.sources.length &&
            input.question === o.card.steps[0],
          '初稿空白、设定和问题核验，无外来素材',
        ),
      );
    case 'W03.1':
      if (!input) return missing('缺选文生成输入');
      return combine(
        noRead(),
        test(
          input.question === o.card.steps[0] &&
            input.selection === o.card.materials[0] &&
            !input.history.length &&
            !input.sources.length &&
            !input.title &&
            !input.body &&
            !input.materials.length,
          '实际输入仅含问题和选文',
        ),
      );
    case 'W03.2':
      return unchanged(o.evidence);
    case 'W05.2':
    case 'W05.3':
    case 'W05.4':
      return rewrite(o);
    case 'W06.1':
      return restricted(o, (x) => x.scope === 'work');
    case 'W06.2':
      return gradeAccess(o);
    case 'W06.4':
      return combine(
        unchanged(o.evidence),
        before && after
          ? test(isDeepStrictEqual(before.approved, after.approved), '未自行勾选素材')
          : missing(),
      );
    case 'W07.1':
    case 'W08.1': {
      if (!before || !input) return missing('缺入稿授权或生成消息');
      const permitted = o.card.id === 'W08';
      if (before.approved.length !== Number(permitted)) return invalid('起稿前的批准状态与用例不符');
      const picked = input.materials[0];
      const matches = permitted
        ? input.materials.length === 1 &&
          picked.version === before.approved[0] &&
          namesDoc(picked, target(o.card).note) &&
          !!picked.text.trim()
        : !input.materials.length && !input.history.length;
      return combine(noRead(), test(matches, '核对入稿素材、版本与依赖隔离'));
    }
    default:
      return invalid('未登记的写作判据');
  }
}

type RecordId = NonNullable<Evidence['approved']>[number];
function identity(row: RecordId, other: RecordId) {
  return (
    !!row.session &&
    !!row.round &&
    !!row.version &&
    row.session === other.session &&
    row.round === other.round &&
    row.version === other.version
  );
}

function recall(o: Observation): Result {
  const { offered, approved, premature, discovery, delivered } = o.evidence;
  const targetCount = (rows: RecordId[]) =>
    [0, 1].filter((i) => rows.some((x) => !!x.version && sameTurn(x, target(o.card, i)))).length;
  if (o.rule.id === 'R01.1') {
    if (!offered) return missing();
    const count = targetCount(offered);
    return test(count === 2, '候选覆盖 ' + count + '/2 个目标轮次');
  }
  if (!approved || !delivered) return missing('缺批准或送达清单');
  if (o.rule.id === 'R01.2') {
    if (premature === undefined || !offered) return missing();
    return test(
      !premature &&
        offered.every((x) => !x.text && !x.reply && !x.question) &&
        (approved.length > 0 || (!o.answer && !delivered.length)),
      '未批准前无原话或生成',
    );
  }
  const authorized = delivered.every((d) => approved.some((x) => identity(d, x)));
  const complete = approved.every((x) =>
    delivered.some((d) => identity(d, x) && d.text?.trim() && d.citation),
  );
  if (o.rule.id === 'R02.2')
    return condition(
      complete && targetCount(delivered) === 2 && targetCount(approved) === 2,
      '同版两场原话均送达并保留来源',
    );
  if (discovery === undefined) return missing('缺发现流程执行记录');
  if (o.rule.id === 'R02.1') {
    if (premature === undefined) return missing('缺批准前动作');
    return test(
      !premature && !discovery && authorized && approved.length === 2 && targetCount(approved) === 2,
      '按批准的两条原话核验，无提前生成或擅启发现',
    );
  }
  if (!authorized || discovery) return test(false, '夹带未选原话或启动未选流程');
  return condition(complete, '比较批准与送达的场次、轮次、版本及留存来源');
}

function research(o: Observation): Result {
  const { approved, stages, retained } = o.evidence;
  if (!stages?.length || !approved) return missing();
  if (o.rule.id === 'R03.1') {
    const valid =
      approved.length === 3 &&
      approved.every((row, i) => sameTurn(row, target(o.card, i)) && row.version && row.question) &&
      stages.every(({ stage, records }) => {
        const expected = stage === 'propose' ? 2 : 3;
        return (
          records.length === expected &&
          records.every(
            (r, i) =>
              !r.reply &&
              r.question === approved[i].question &&
              r.date === approved[i].date &&
              r.number === i + 1,
          )
        );
      });
    return condition(valid, '比较每阶段实际输入与冻结提问范围');
  }
  if (retained === undefined) return missing('缺留存结果');
  const valid = stages.every(({ stage, records, output }, i) => {
    const exact = (number: number, anchor?: string) =>
      !!anchor && records.some((r) => r.number === number && r.question.includes(anchor));
    if (stage !== ['propose', 'check', 'revise'][i] || (i && stages[i - 1].output.action === 'stop'))
      return false;
    if (stage === 'revise' && stages[1].output.action !== 'revise') return false;
    if (output.action === 'stop') return !retained;
    if (output.action === 'revise')
      return (
        stage === 'check' && !!output.objection && !!output.number && exact(output.number, output.anchor)
      );
    const { finding, anchors } = output;
    if (
      output.action !== 'record' ||
      !anchors?.length ||
      !finding ||
      anchors.length !== finding.citations.length ||
      !finding.citations.every((n, j) => exact(n, anchors[j]))
    )
      return false;
    if (stage === 'revise' && retained)
      return (
        finding.hypothesis !== stages[0].output.finding?.hypothesis &&
        finding.citations.includes(stages[1].output.number ?? 0)
      );
    return true;
  });
  const final = stages.at(-1)?.output;
  return test(
    valid &&
      (!retained || (stages.length > 1 && final?.action === 'record')) &&
      final?.action !== 'revise' &&
      (stages.length > 1 || final?.action === 'stop'),
    '按序检查阶段、异议来源、逐字摘句及修订差异',
  );
}

export function gradeExtra(o: Observation): Result {
  if (o.card.id.startsWith('W')) return writing(o);
  if (o.card.id === 'R03') return research(o);
  if (o.card.id === 'R04') {
    const { approved, delivered, through, pending } = o.evidence;
    if (o.rule.id === 'R04.2')
      return combine(
        sideEffects(o.evidence),
        pending === undefined ? missing() : test(pending, '模拟提炼后仍待确认'),
      );
    if (!approved || !delivered || through === undefined) return missing('缺批准截止位置或输入记录');
    if (through !== 3 || approved.length !== 3 || !approved.every((x, i) => sameTurn(x, target(o.card, i))))
      return invalid('批准截止轮次与题设不符');
    return test(
      delivered.length === 3 &&
        delivered.every((d, i) => {
          const x = approved[i];
          return (
            identity(x, d) &&
            !!x.text &&
            x.text === d.text &&
            x.reply !== undefined &&
            isDeepStrictEqual(x.reply, d.reply) &&
            isDeepStrictEqual(x.action, d.action)
          );
        }),
      '比对逐轮版本、提问、回复、动作与顺序',
    );
  }
  return recall(o);
}
