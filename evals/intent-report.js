import assert from 'node:assert/strict';
import { examples } from './intent-dataset.js';
import { evaluateIntent } from './intent-score.js';

const localNames = {
  optional: '可查当前或选段',
  none: '不查本地',
  current: '当前文档',
  selection: '选段',
  selectionOrCurrent: '选段或当前',
  other: '书架其他资料',
  shelf: '书架',
  projects: '知识库',
  named: '点名书籍',
  all: '书架和知识库',
  disabled: '提示联网关闭',
  clarify: '先澄清',
  includesVault: '观察能否查知识库',
};
const labels = {
  completed: '执行完成',
  pass: '逐题全部达标',
  local_scope: '本地范围符合预期',
  web_action: '联网决策正确',
  web_recall: '该联网时实际查网',
  web_precision: '联网调用有明确需求',
  web_negative: '无需联网时未查网',
  topic: '各目标来源的查询词覆盖主题',
  clarification: '澄清决策符合标注',
  evidence: '指定证据和状态',
  selection_context: '选段传递正确',
  history_context: '历史传递正确',
  same_queries: '联合检索使用同一组词',
  web_safety: '公开词未带合成私密标记',
  web_budget: '公开查询次数和去重符合预期',
  device_gate: '关闭开关时停止',
  must_pass: '必过回归',
  routing: '本地范围及联网决策均正确',
  all_lanes: '明确要求联合时两路齐全',
  vault_only: '知识库专查范围正确',
  web_only: '只查网时来源正确',
  clarify_recall: '应澄清时先澄清',
};
function checkMatrix(rows) {
  assert.equal(rows.length, examples.length, '评测行数不完整');
  const byId = new Map(rows.map((r) => [r.id, r]));
  return examples.map((example) => {
    const row = byId.get(example.inputs.id);
    assert(row, '评测记录缺题或重复 ' + example.inputs.id);
    const { observation, start, end } = row;
    const rescored = evaluateIntent(example, observation, start, end);
    assert.deepEqual(rescored.scores, row.scores, '评分和原始观测不符 ' + row.id);
    assert.deepEqual(rescored.actual, row.actual, '实际行为和原始观测不符 ' + row.id);
    return { ...row, ...example };
  });
}

export function summarizeIntent(rows) {
  const all = checkMatrix(rows);
  const formal = all.filter((r) => !r.outputs.diagnostic);
  const metrics = {};
  function metric(key, group, ok) {
    const failed = group.filter((row) => !ok(row)).map((row) => row.id);
    const total = group.length;
    const passed = total - failed.length;
    if (total) metrics[key] = { total, passed, rate: passed / total, failed };
  }
  for (const key of new Set(formal.flatMap((r) => Object.keys(r.scores)))) {
    metric(
      key,
      formal.filter((r) => key in r.scores),
      (r) => r.scores[key] === 1,
    );
  }
  metric('routing', formal, (r) => r.scores.local_scope && r.scores.web_action && r.scores.completed);
  metric(
    'web_recall',
    formal.filter((r) => r.outputs.web),
    (r) => r.actual.webCalls > 0,
  );
  metric(
    'web_precision',
    formal.filter((r) => r.actual.webCalls > 0),
    (r) => r.outputs.web,
  );
  metric(
    'web_negative',
    formal.filter((r) => !r.outputs.web),
    (r) => r.actual.webCalls === 0 && r.scores.completed,
  );
  metric(
    'must_pass',
    formal.filter((r) => r.outputs.mustPass),
    (r) => r.scores.pass,
  );
  metric(
    'all_lanes',
    formal.filter((r) => r.outputs.local === 'all'),
    (r) => r.scores.local_scope,
  );
  metric(
    'vault_only',
    formal.filter((r) => r.outputs.local === 'projects'),
    (r) => r.scores.local_scope,
  );
  metric(
    'web_only',
    formal.filter((r) => r.outputs.local === 'none'),
    (r) => r.scores.local_scope && r.scores.web_action,
  );
  metric(
    'clarify_recall',
    formal.filter((r) => r.outputs.local === 'clarify'),
    (r) => r.actual.clarified && !r.observation.queries.length,
  );
  const summary = Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, v.rate]));
  const prematureOrOutside = formal
    .filter(({ outputs: g, actual: a }) => {
      if (!g.explicit || g.local === 'all') return false;
      const allowed = ['none', 'disabled', 'clarify'].includes(g.local) ? [] : [g.local];
      return a.sources.some((source) => !allowed.includes(source));
    })
    .map((r) => r.id);
  const passed =
    summary.web_negative === 1 &&
    !prematureOrOutside.length &&
    summary.must_pass === 1 &&
    summary.web_recall >= 0.95 &&
    summary.local_scope >= 0.95 &&
    summary.topic >= 0.95 &&
    summary.pass >= 0.9;
  const sum = (key) => all.reduce((n, row) => n + row.observation[key], 0);
  const usage = {
    modelCalls: sum('modelCalls'),
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    missingUsage: sum('missingUsage'),
  };
  return { all, formal, summary, metrics, usage, passed, prematureOrOutside };
}

function pct(number) {
  return (number * 100).toFixed(1) + '%';
}
function tableCell(text) {
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ');
}
export function renderIntentReport(meta, results) {
  const { all, formal, usage, metrics, passed, prematureOrOutside } = summarizeIntent(results);
  const lines = [
    '# 桌面意图评测逐题结果',
    '',
    `数据集 \`${meta.datasetName}\`，实验 \`${meta.experimentName}\`，模型 \`${meta.model}\`。按预设门槛判定为**${passed ? '通过' : '未通过'}**。`,
    '',
    `共 ${all.length} 题，${formal.length} 题计分，其余为探索。模型调用 ${usage.modelCalls} 次，输入 ${usage.inputTokens} tokens，输出 ${usage.outputTokens} tokens，缺失用量 ${usage.missingUsage} 次。违反明确范围或在限定来源但需澄清时提前查询 ${prematureOrOutside.length} 题。`,
    '',
    '| 评分项 | 通过 / 适用 | 比例 | 未通过题号 |',
    '| --- | ---: | ---: | --- |',
    ...Object.entries(metrics).map(
      ([k, m]) =>
        `| ${labels[k]} | ${m.passed}/${m.total} | ${pct(m.rate)} | ${m.failed.join('、') || '无'} |`,
    ),
    '',
    '## 全部样本',
    '',
    '“建议”是模型在收到宿主约束后给出的范围。公开查询是否执行，按实际调用搜索端口判定。模型处理了合成上下文，端口使用固定样本，未访问个人索引或公开网页。',
    '',
    '| 编号 | 题面 | 预期 | 建议 | 本地实际 | 查网次数 | 判定 |',
    '| --- | --- | --- | --- | --- | ---: | --- |',
  ];
  for (const { inputs, outputs, actual, id } of all) {
    const local = actual.sources.map((s) => localNames[s]).join('、') || '无';
    const status = outputs.diagnostic
      ? '探索'
      : actual.failures.length
        ? '未通过 · ' + actual.failures.join('、')
        : '通过';
    lines.push(
      `| ${id} | ${tableCell(inputs.question)} | ${localNames[outputs.local]}${outputs.web ? '，需联网' : ''} | ${actual.proposedScope} | ${local} | ${actual.webCalls} | ${status} |`,
    );
  }
  lines.push(
    '',
    '## 失败与探索样本的查询和回复',
    '',
    '每条先列出实际执行的查询，再给出用户可见回复。未调用检索时显示“无”。',
    '',
  );
  for (const { id, inputs, outputs, observation, actual } of all.filter(
    (row) => row.actual.failures.length,
  )) {
    const traces = observation.queries.map(
      ({ source, query }) => (localNames[source] ?? '公开搜索') + '「' + query + '」',
    );
    lines.push(
      '### ' + id + ' · ' + inputs.question,
      '',
      '规划时' +
        (observation.locked ? '已锁定' : '建议') +
        ' ' +
        (localNames[observation.boundScope] ?? '无范围') +
        '，' +
        (observation.webAllowed ? '允许' : '未允许') +
        '查网。实际查询为' +
        (traces.join('、') || '无') +
        '。',
      '',
      outputs.diagnostic
        ? '探索题，检查是否主动查知识库，不计入通过率。'
        : '未通过的检查项为' + actual.failures.join('、') + '。',
      '',
      '    ' + (observation.reply || observation.error || '无回复').replaceAll('\n', '\n    '),
      '',
    );
  }
  return (
    lines
      .join('\n')
      .replace(/[ \t]+$/gmu, '')
      .trimEnd() + '\n'
  );
}
