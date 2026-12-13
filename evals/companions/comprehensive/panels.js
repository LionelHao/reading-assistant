import { volumes } from './dataset.js';
const scenes = { open: '无提示回顾', discussion: '日常接续', linked: '已确认的长期问题' };
const paths = { standard: '标准窗口', pressure: '124 场压力', fixed: '另给指定材料' };
export function volumeName(row) {
  return volumes[row.volume];
}
export function caseNote(row, card, esc, details, table) {
  const notes = [
    '<b>040-' +
      esc(row.id) +
      '</b>　' +
      esc(volumeName(row)) +
      ' · ' +
      (row.ref ? esc(row.origin + ' / ' + row.ref) : '新编'),
    row.textbook ? '使用合成教材片段，本次未核对原书。' : '',
  ];
  const cross = row.events.find((e) => e.kind === 'cross-reading')?.detail;
  if (cross) {
    const yes = (value) => (value ? '已收到' : '未收到');
    notes.push(
      table(
        ['实际范围', '规划收到划线', '发言收到原书', '发言收到对读书'],
        [[esc(cross.scope), yes(cross.originInPlan), yes(cross.originInSpeech), yes(cross.otherInSpeech)]],
      ),
    );
  }
  if (row.memory) {
    const evidence = Object.entries(paths).flatMap(([key, name]) => {
      const branch = row.memory[key];
      if (!branch) return [];
      const positions = (rows) =>
        rows.map((s) => s.position + '（第 ' + s.rounds.join('、') + ' 轮）').join('，') || '无';
      return [
        [
          name + ' · ' + branch.size + ' 场',
          esc(positions(branch.selected)),
          esc(positions(branch.delivered)),
          branch.targetComplete ? '齐全' : '未齐',
        ],
      ];
    });
    const target = card.memory?.refs
      .map((r) => r.position + '（第 ' + r.rounds.join('、') + ' 轮）')
      .join('，');
    notes.push(
      '标准窗口' +
        (row.memory.standard.targetComplete ? '收齐指定材料' : '未收齐指定材料') +
        '。' +
        (target ? '题册原位置为 ' + esc(target) + '。各窗口按原始位置显示。' : ''),
    );
    notes.push(table(['窗口', '选中位置', '交付位置', '题册目标'], evidence));
    if (row.memory.fixed?.reply)
      notes.push(
        details(
          '另给材料后的模拟答复 · 不计入主结果',
          '<div class="speech">' + esc(row.memory.fixed.reply) + '</div>',
        ),
      );
  }
  notes.push(
    details(
      '读者意图与执行要求',
      '<p>' +
        esc(card.intent) +
        '</p><p>需要做到　' +
        esc(card.required.join(' · ')) +
        '</p><p>不可发生　' +
        esc(card.forbidden.join(' · ')) +
        '</p>',
    ),
  );
  return '<div class="context">' + notes.filter(Boolean).join(' ') + '</div>';
}
export function panels(report, { table, esc, details, link }) {
  const { suite: s, rows } = report;
  const counts = (g) => (g ? g.pass + ' / ' + g.size : '—');
  const entries = Object.entries(s.volumes).filter(([, v]) => v.size);
  const title = entries.map(([key, v]) => volumes[key] + ' ' + counts(v) + ' 题符合').join('　·　');
  const groups = s.all.groups.map((g) => [
    esc(g.key + '　' + g.title),
    g.weight + '%',
    counts(g),
    ...entries.map(([, v]) => counts(v.groups.find((x) => x.key === g.key))),
    g.fail,
    g.unresolved,
    rows
      .filter((r) => r.id[0] === g.key && r.hard !== 'pass')
      .map((r) => link(r.id))
      .join(' ') || '—',
  ]);
  const paired = s.families.filter((g) => g.expected > 1 && g.complete);
  const score =
    s.processIndex == null
      ? '范围或判据不完整，不计算全卷加权值。'
      : '仅验证计分公式，自动检查按十项权重折算为 ' + s.processIndex.toFixed(2) + ' / 100。';
  const grouped = details(
    paired.length
      ? '完整对照组 · ' + paired.filter((g) => g.pass).length + ' / ' + paired.length + ' 组自动检查全过'
      : '本次未包含完整对照组',
    table(
      ['故事', '本次题号', '对照'],
      s.families
        .filter((g) => g.expected > 1)
        .map((g) => [
          esc(g.family),
          g.ids.map(link).join('　'),
          !g.complete ? '未跑全组' : g.pass ? '全过' : '有差异或缺证',
        ]),
    ),
  );
  let html =
    '<div class="panel"><h2>综合卷 · ' +
    title +
    '</h2><p>只统计自动检查。使用模拟规划和模拟发言，语义另审。' +
    (s.textbooks.length ? '其中 ' + s.textbooks.length + ' 题使用合成教材页，未验证原书。' : '') +
    '</p>' +
    table(
      ['能力', '权重', '符合 / 已跑', ...entries.map(([key]) => volumes[key]), '差异', '未判定', '查看差异'],
      groups,
    ) +
    grouped +
    details(
      '计分与范围',
      '<p>每项先算符合比例，再乘以该项权重。' +
        score +
        ' 未给出产品能力得分。预留卷没有记忆题。补充运行和故障对照不进入主分。</p>',
    ) +
    '</div>';
  const lost = rows.filter((row) =>
    row.events.some(
      (e) =>
        e.kind === 'cross-reading' &&
        e.detail.otherInSpeech &&
        !e.detail.originInSpeech &&
        !e.detail.originInPlan,
    ),
  );
  if (lost.length)
    html +=
      '<div class="panel issue"><b>跨书联想 · ' +
      lost.length +
      ' 题缺少原划线</b><p>规划时已看不到原划线。发言时收到对读书，缺少原书证据。打开题号可查实际范围、接收记录与引用检查。</p>' +
      lost.map((row) => link(row.id)).join('　') +
      '</div>';
  if (s.coverage.length) {
    const missing = rows.filter((r) => r.memory && !r.memory.standard.targetComplete);
    html +=
      '<div class="panel"><h2>记忆 · 指定场次和轮次是否到齐</h2><p>先在独立历史中寻找，再另开一场，只给指定材料。模拟发言用授权原话核对交付，不能证明伙伴理解了它们之间的关系。</p>' +
      table(
        ['入口', '条件', '排序方式', '材料到齐 / 运行', '流程符合'],
        s.coverage.map((x) => [
          scenes[x.kind],
          x.branch === 'standard' && x.kind !== 'linked' ? '24 场' : paths[x.branch],
          esc(x.ranking.join('、') || '—'),
          x.complete + ' / ' + x.size,
          x.pass + ' / ' + x.size,
        ]),
      ) +
      (missing.length ? '<p>标准窗口未收齐　' + missing.map((r) => link(r.id)).join('　') + '</p>' : '') +
      '<small>材料覆盖单列。不同解释和应当克制的对照题仍需核对原话，不把选中率当作思想发现得分。</small></div>';
  }
  return html;
}
