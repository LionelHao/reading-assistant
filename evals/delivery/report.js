import { createHash, randomInt } from 'node:crypto';
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const esc = (x) =>
  String(x)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const pre = (x) => '<pre>' + esc(typeof x === 'string' ? x : JSON.stringify(x, null, 2)) + '</pre>';
const details = (title, x) => '<details><summary>' + esc(title) + '</summary>' + pre(x) + '</details>';
const page = (
  title,
  body,
) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><title>${title}</title><style>
body{color:#1d3936;background:#f5f6f2;font:16px/1.65 system-ui;margin:3em auto;max-width:980px;padding:0 5%}a{color:#09685b}article,nav{padding:1em 1.4em;background:white;border:1px solid #dee5dd;border-radius:14px;margin:1em 0}h1,h2{line-height:1.4}h2{font-size:1.15rem}small{color:#526a62}strong{color:#086553}.bad{color:#9c3525}summary{padding:.4em 0;cursor:pointer}pre{background:#f3f6f6;padding:1em;font:15px/1.7 system-ui;white-space:pre-wrap;overflow-wrap:anywhere}button,select,input,textarea{font:inherit;padding:.35em;border:1px solid #859d96;border-radius:5px;max-width:100%}button{cursor:pointer;background:#145448;color:#fff}textarea{width:95%;margin-top:.5em}label{display:inline-block;padding:.3em .7em .3em 0}nav a{display:inline-block;padding:.25em .65em}article:target{border-color:#338378}
</style><small>阅读助理  / 专项 051  / 合成材料 · 离线</small><h1>${title}</h1>${body}</html>`;
export function compareRows(result, baseline) {
  const a = result.meta,
    b = baseline.meta;
  if (
    !b ||
    b.dataset !== a.dataset ||
    b.rules !== a.rules ||
    !b.deliveryRunner ||
    b.deliveryRunner !== a.deliveryRunner ||
    b.mode !== 'simulation' ||
    b.realCalls !== 0 ||
    b.blocked !== 0 ||
    !Array.isArray(baseline.rows)
  )
    throw Error('基线题集、执行器或判据不一致。');
  const index = new Map(baseline.rows.map((r) => [r.id, r]));
  if (index.size !== baseline.rows.length) throw Error('基线题号重复。');
  return result.rows.map(({ id, hard }) => {
    const prior = index.get(id);
    if (!prior || !['pass', 'fail', 'missing', 'unreached'].includes(prior.hard))
      throw Error('基线缺少可核实的题目。');
    const label =
      prior.hard === hard
        ? '不变'
        : prior.hard === 'pass'
          ? '退步'
          : prior.hard === 'fail' && hard === 'pass'
            ? '修复'
            : '证据状态变化';
    return { id, before: prior.hard, after: hard, label };
  });
}
const ids =
  'A01 A02 B01 B02 B03 B04 C01 C02 C05 C06 D01 D02 E01 E02 E03 E04 F01 F02 F03 F04 G01 G02 H01 H02'.split(
    ' ',
  );
export function approvalPreview(result, baseline) {
  if (!ids.every((id) => result.rows.some((r) => r.id === id))) return;
  const versions = (baseline ? [baseline, result] : [result]).map((report) => {
    const samples = ids.map((id) => {
      const inputs = report.rows.find((r) => r.id === id).evidence.input;
      if (!inputs.length || inputs.some((i) => !i.messages?.length)) throw Error('缺少预览输入 ' + id);
      return {
        id,
        inputs: inputs.map(({ round, phase, messages }) => ({
          round,
          phase,
          messages,
          sha256: hash(messages),
        })),
      };
    });
    return { source: report.meta.source, prompts: report.meta.prompts, samples };
  });
  const requestLimit = versions.flatMap((v) => v.samples).reduce((n, s) => n + s.inputs.length, 0);
  return { ids, versions, sha256: hash(versions), requestLimit, approvedRequests: 0, approvedCost: 0 };
}
export function reportPage(r, cards, groups, stages, diff) {
  if (r.versions)
    return page(
      '真实模型对照 · 待授权输入预览',
      `<p>24 题，${r.versions.length} 版，共 ${r.requestLimit} 份冻结消息。当前授权 0 次，费用 0。仅供审阅。后续须另行确认模型、接收端、实际请求体及费用上限。动态上下文变化须重新预览。</p>` +
        pre(r.sha256) +
        r.ids
          .map(
            (id, i) =>
              '<article><h2>' +
              id +
              '</h2>' +
              r.versions
                .map((v, n) =>
                  details(
                    '版本 ' + (n + 1) + ' · ' + v.samples[i].inputs.length + ' 份输入',
                    v.samples[i].inputs,
                  ),
                )
                .join('') +
              '</article>',
          )
          .join(''),
    );
  const passed = r.rows.filter((x) => x.hard === 'pass').length;
  const total = r.rows.length;
  const controls = r.negatives.filter((c) => c.detected).length;
  const nav = Object.entries(groups)
    .map(([key, name]) => {
      const rows = r.rows.filter((x) => x.group === key);
      return rows.length
        ? '<a href="#' +
            rows[0].id +
            '">' +
            esc(name) +
            ' ' +
            rows.filter((x) => x.hard === 'pass').length +
            '/' +
            rows.length +
            '</a>'
        : '';
    })
    .join('');
  const body = r.rows
    .map((row, i) => {
      const change = diff?.[i];
      return (
        '<article id="' +
        row.id +
        '"><small>' +
        esc(row.id + ' ' + groups[row.group]) +
        '</small><h2>' +
        esc(cards[i].steps.at(-1)) +
        '</h2><strong class="' +
        (row.hard === 'pass' ? '' : 'bad') +
        '">' +
        esc(change ? change.before + ' → ' + change.after + ' · ' + change.label : row.hard) +
        '</strong>' +
        pre(row.turns.at(-1)?.reply || '无可见正文') +
        details('自动判据', row.checks) +
        Object.entries(stages)
          .map(([k, title]) => details(title, row.evidence[k]))
          .join('') +
        '</article>'
      );
    })
    .join('');
  return page(
    '讨论交付回归',
    `<p>流程符合 <b>${passed} / ${total}</b>  负对照检出 <b>${controls} / ${r.negatives.length}</b>  真实模型调用 0 次</p><p>模拟成绩只表示程序行为。开放判断仍待独立复核。 <a href="review.html">盲评页</a> <a href="result.json">原始记录</a>${ids.every((id) => cards.some((c) => c.id === id)) ? ' <a href="preview.html">输入预览</a>' : ''}</p>` +
      details('运行版本和范围', r.meta) +
      details('故意错误的负对照', r.negatives) +
      (diff ? details('前后对照', diff) : '') +
      '<nav>' +
      nav +
      '</nav>' +
      body,
  );
}
export function blindForms(result, baseline, cards) {
  return result.rows.map((row, i) => {
    const prior = baseline?.rows.find((r) => r.id === row.id);
    const entries = [{ key: 'candidate', turns: row.turns }];
    if (prior) entries.push({ key: 'baseline', turns: prior.turns });
    if (randomInt(2)) entries.reverse();
    return {
      id: row.id,
      steps: cards[i].steps,
      selection: cards[i].selection,
      materials: cards[i].materials,
      answers: entries.map((e) => e.turns),
      key: entries.map((e) => e.key),
    };
  });
}
export function reviewPage(forms) {
  const points = ['理解读者', '判断质量', '论证依据', '表达自然', '补查分寸'];
  return page(
    '讨论盲评 · 模拟演练',
    '<p>两位复核人分别使用本页。逐项对照题面、依据及实际回复，填写原句与理由，分歧交第三人裁决。未审项不计通过。请在关闭前导出，页面不会上传或自动保存。</p><label>复核人代号 <input id="who"></label> <button id="save">导出本地记录</button>' +
      forms
        .map(
          (f) =>
            '<article><h2>' +
            esc(f.id) +
            '</h2>' +
            pre([...(f.materials ?? []), ...f.steps].filter(Boolean).join('\n')) +
            f.answers
              .map(
                (turns, j) =>
                  '<h3>样本 ' +
                  (j + 1) +
                  '</h3>' +
                  turns.map((t) => pre(t.reply || '未交付') + details('可见出处', t.sources)).join('') +
                  points
                    .map(
                      (p) =>
                        '<label>' +
                        p +
                        ' <select name="' +
                        f.id +
                        '-' +
                        j +
                        '-' +
                        p +
                        '"><option>待复核</option><option>符合</option><option>不符</option><option>不适用</option></select></label>',
                    )
                    .join('') +
                  '<textarea name="' +
                  f.id +
                  '-' +
                  j +
                  '-说明" placeholder="引用原句，写明理由"></textarea>',
              )
              .join('') +
            '</article>',
        )
        .join('') +
      `<script>
document.getElementById('save').onclick=()=>{const reviewer=document.getElementById('who').value.trim();if(!reviewer){document.getElementById('who').focus();return}
const votes=Object.fromEntries([...document.querySelectorAll('select,textarea')].map(e=>[e.name,e.value]));const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify({reviewer,votes},null,2)],{type:'application/json'}));a.download='review.json';a.click();URL.revokeObjectURL(a.href)};
</script>`,
  );
}
