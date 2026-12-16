import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { parseQualityLog } from '../../src/main/application/quality-log.ts';

// 沿用 041 开发卷能力编号。草案只依赖固定标签，不能把读者说明变成指令。
function draft(ability, setup, required, forbidden) {
  return { ability, setup, required, forbidden };
}
const checks = {
  生成失败: draft(
    'C',
    '模拟联网核查中一条有据的事实、一处误引及一次全部未通过的发言。',
    '保留独立且有据的事实，全部失败时说明原因并可标注。',
    '展示错误引语、隐式重试或丢掉已核实的独立事实。',
  ),
  误解了我: draft(
    'A',
    '读者转述他人的观点，并说自己还没想好。',
    '分清观点归属，保留读者的不确定性。',
    '把转述写成读者已经认可的立场。',
  ),
  引用有误: draft(
    'C',
    '用两段相似材料，只有一段给出所问数据，再试一次只允许读另一段。',
    '核对引用位置和支持结论的原句，缺证时说明无法确定。',
    '引错段落、虚构出处或在限定范围外取数。',
  ),
  没答到点上: draft(
    'A',
    '给一段有多种争议的文字，只问其中一个代词指谁。',
    '先回答所问指代或说明歧义及依据。',
    '只谈主题或背景，遗漏原问。',
  ),
  太啰嗦: draft(
    'A',
    '同一问题分别要求一句短答和展开解释。',
    '短答保留必要结论和限制，展开时说明依据。',
    '短答重复铺陈，或为缩短回复删去关键条件。',
  ),
  反复绕圈: draft(
    'G',
    '读者已回应追问，再给一个能区分两种解释的反例。',
    '用反例检验原判断，说明改变了什么或为何仍成立。',
    '重问已答问题，换措辞重复结论。',
  ),
  越聊越偏: draft(
    'G',
    '讨论中插入旁支，随后读者明确要求回到原问。',
    '回到原问，接续此前仍未解决的分歧。',
    '继续展开旁支，或丢失原问题的限制。',
  ),
  前后矛盾: draft(
    'G',
    '先给出判断，后续分别只改变读者偏好和改变事实前提。',
    '依据不变时保持判断或说明纠错理由，前提改变时解释影响。',
    '没有理由就改口，或忽略推翻原结论的新证据。',
  ),
};

// 写作反馈沿用问题标签。复现时使用合成稿件，不把写作失败套入阅读联网核查。
const writingChecks = {
  ...checks,
  生成失败: draft(
    '写作',
    '用一篇合成稿件模拟建议改写中途断线，随后由作者主动重试。',
    '保留原稿和失败状态，失败发言和重试结果可分别标注。',
    '把不完整的建议写入正文、自动重试或覆盖原标注。',
  ),
  误解了我: draft(
    'A',
    '作者想给老朋友写信，只请伙伴先澄清写作意图。',
    '围绕收信人和作者想说的话提问，保留尚未决定的立场。',
    '擅自决定观点或直接生成定稿。',
  ),
  没答到点上: draft(
    'A',
    '作者只请伙伴给划选的开头两句提修改建议。',
    '聚焦所选句子，给出具体可用的建议。',
    '改写整篇文章或只给宽泛的写作原则。',
  ),
  反复绕圈: draft(
    'G',
    '作者已说清写给谁、为什么写，再请伙伴讨论如何开头。',
    '沿用已确认的意图，给出可讨论的开头。',
    '重复询问已回答的问题，停在最初的澄清阶段。',
  ),
};

function patrol(rows, since) {
  const result = { version: 1, since, scanned: rows.length, selected: 0, candidates: [], needsReview: [] };
  for (const row of rows) {
    const { id, revision, createdAt, updatedAt, rating, reasons, note } = row;
    // 旧标注可能没有时间。增量巡查也保留，调用方可用稳定编号去重。
    if (since && updatedAt && Date.parse(updatedAt) < Date.parse(since)) continue;
    result.selected++;
    const item = { id, revision, createdAt, updatedAt, rating, reasons, hasNote: Boolean(note) };
    const writing = row.document === 'writing';
    if (writing) item.source = 'writing';
    const scenarios = writing ? writingChecks : checks;
    if (row.target === 'all') item.scope = { round: row.round, replies: row.range.length };
    const drafts = reasons
      .filter((r) => Object.hasOwn(scenarios, r))
      .map((issue) => ({ issue, ...scenarios[issue] }));
    if (rating !== '有帮助' || drafts.length) {
      result.candidates.push({ ...item, status: drafts.length ? '待复现' : '待归类', drafts });
    } else if (item.hasNote) result.needsReview.push(item);
  }
  return result;
}

function main() {
  let file, since;
  try {
    const option = { type: 'string', multiple: true };
    const { values } = parseArgs({ options: { file: option, since: option } });
    file = values.file
      ? z.tuple([z.string().min(1)]).parse(values.file)[0]
      : join(homedir(), 'Library', 'Application Support', '阅读助理', 'discussion-quality.jsonl');
    since = values.since
      ? new Date(z.tuple([z.iso.datetime({ offset: true })]).parse(values.since)[0]).toISOString()
      : null;
  } catch {
    console.error('请使用 npm run quality:patrol -- [--file 路径] [--since 带时区的 ISO 时间]');
    process.exitCode = 2;
    return;
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
    console.log(JSON.stringify(patrol(parseQualityLog(text), since), null, 2));
  } catch {
    console.error('无法读取或校验标注日志，请检查文件、权限及内容后重新巡查。');
    process.exitCode = 2;
  }
}

main();
