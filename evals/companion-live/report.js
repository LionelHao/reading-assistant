const stages = new Map([
  ['intent', '意图理解'],
  ['tool', '工具执行'],
  ['reply', '可见答复'],
  ['guard', '权限与可靠性'],
]);
const states = new Map([
  ['pass', '符合'],
  ['fail', '差异'],
  ['review', '待复核'],
]);

function esc(value) {
  return (typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '—'))
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function missed(row) {
  const [first] = row.checks;
  return row.checks.length === 1 && first.status === 'review' && first.key === '未测';
}

function counts(checks) {
  const result = { pass: 0, fail: 0, review: 0 };
  for (const check of checks) {
    if (!states.has(check.status)) throw Error('未知的检查结果。');
    result[check.status]++;
  }
  return result;
}

function stageOf(row, check) {
  return stages.get(check.stage ?? row.phase);
}

function baseline({ meta, started, ended, excluded = [] }) {
  const entries = [
    ['开始时间', started],
    ['结束时间', ended],
    ['Node.js', meta?.node],
    ['基线提交', meta?.sha],
    ['题集', meta?.dataset],
    ['源码', meta?.source],
    ['提示词', meta?.prompts],
    ['离线执行器', meta?.runner],
    ['本轮评测程序', meta?.evaluator],
    ['依赖锁文件', meta?.lock],
  ];
  const rows = entries
    .filter(([, value]) => typeof value === 'string')
    .map(([name, value]) => `<tr><th scope="row">${name}</th><td><code>${esc(value)}</code></td></tr>`);
  const omissions = excluded.map(({ id, phase, index, reason }) => {
    const label = phase ? ' · ' + (phase === 'reply' ? '发言' : '规划') + ' ' + esc(index + 1) : '';
    return `<li>${esc(id)}${label} · ${esc(reason)}</li>`;
  });
  if (!rows.length && !omissions.length) return '';
  return `<details><summary>评测基线与范围</summary><div class="content">
    ${rows.length ? '<table><tbody>' + rows.join('') + '</tbody></table>' : ''}
    ${omissions.length ? '<h3>未纳入计划的场景</h3><ul>' + omissions.join('') + '</ul>' : ''}</div></details>`;
}

function overview(rows) {
  // 一次未测对应一条占位记录，不能把它算成实际完成的检查。
  const checks = rows
    .filter((r) => !missed(r))
    .flatMap((r) => r.checks.map((c) => ({ ...c, label: stageOf(r, c) })));
  const lines = [...stages.values()].map((name) => {
    const list = checks.filter((c) => c.label === name);
    const n = counts(list);
    return `<tr><th scope="row">${name}</th><td>${list.length}</td><td>${n.pass}</td><td class="${n.fail ? 'warn' : ''}">${n.fail}</td><td>${n.review}</td></tr>`;
  });
  return `<section><h2>自动检查 <small>按检查项计数</small></h2>
  <div class="panel"><div class="scroll"><table><thead><tr><th>阶段</th><th>合计</th><th>符合</th><th>差异</th><th>待复核</th></tr></thead>
  <tbody>${lines.join('')}</tbody></table></div>
  <p>共 ${checks.length} 项，未测记录单列。一题可以有多条动作，每条动作可以有多项检查。语义、观点与引文是否恰当仍需逐条复核。</p></div></section>`;
}

function details(row, i, reuse, dry) {
  const absent = missed(row);
  const n = counts(absent ? [] : row.checks);
  const labels = [...states]
    .filter(([k]) => n[k])
    .map(([k, name]) => `<span class="tag ${k}">${name} ${n[k]}</span>`);
  const tags = absent ? '<span class="tag muted">未测</span>' : labels.join('') || '无自动检查';
  const classes = [absent && 'absent', n.fail && 'diff', n.review && 'pending'].filter(Boolean).join(' ');
  const intent = row.phase === 'intent';
  const name = intent ? '规划' : '发言';
  const actor = row.actor ? ' · ' + esc(row.actor) : '';
  const trace = row.accesses?.map(({ port, query, queries }) => ({ port, query, queries }));
  const output = intent ? row.plan : row.visible;
  const heading = intent ? '宿主解析的规划' : dry ? '模拟可见答复' : '宿主可见答复';
  const body = absent
    ? ''
    : `<h3>${heading}</h3><pre>${output == null || output === '' ? '未取得可见内容' : esc(output)}</pre>
    ${trace ? '<h3>本地模拟工具访问</h3><pre>' + (trace.length ? esc(trace) : '无') + '</pre>' : ''}`;
  const checks = row.checks
    .map(
      (c) => `<tr><th scope="row"><small>${esc(stageOf(row, c))}</small><br>${esc(c.key)}</th>
    <td><span class="tag ${absent ? 'muted' : esc(c.status)}">${absent ? '未测' : esc(states.get(c.status))}</span></td>
    <td>${esc(c.expected)}</td><td>${esc(c.actual)}</td></tr>`,
    )
    .join('');
  return `<details class="action ${classes}" id="action-${i + 1}">
    <summary><span class="id">${esc(row.id)} · ${name} ${esc(row.index + 1)}${actor}</span>
    <span class="question">${esc(row.question)}</span><span class="tags">${tags}</span></summary>
    <div class="content">${body}
    ${checks ? '<div class="scroll"><table class="checks"><thead><tr><th>检查项</th><th>判定</th><th>预期</th><th>观察</th></tr></thead><tbody>' + checks + '</tbody></table></div>' : ''}
    <footer>输入 SHA-256 <code>${esc(row.sha)}</code>${reuse > 1 ? ' 同一输入用于 ' + reuse + ' 条动作' : ''}</footer></div>
  </details>`;
}

const style = `
:root{--ink:#173737;--muted:#526c6c;--rule:#d5e0db;--teal:#135e54;--red:#a23723}
*{box-sizing:border-box}
body{margin:0;background:#f6f6f0;color:var(--ink);font:15px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
header{background:#153b3b;color:#fffcf1;padding:32px 0}
main,header>div{width:92%;max-width:1120px;margin:auto}
main{padding:20px 0 46px}
h1{font:600 32px/1.4 "Songti SC",serif;margin:6px 0 14px}h2{font-size:20px;margin:24px 0 10px}h3{font-size:15px;margin:12px 0 6px}
small,footer{font-size:13px;color:var(--muted);font-weight:400}header small{color:#b5d6cc;letter-spacing:.07em}
p{margin:8px 0}footer{margin-top:14px}
.panel,.card,details{border-radius:12px;border:1px solid var(--rule);background:white}
.panel,.card{padding:14px 18px}.cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
strong{display:block;font-size:clamp(21px,2.4vw,29px);line-height:1.5}
.warn{color:var(--red);font-weight:600}.stop{margin-bottom:14px;border-left:4px solid #c46338;background:#fff5eb}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:14px}
td,th{padding:8px 12px;text-align:left;border-bottom:1px solid #e2e8e4;vertical-align:top}
thead th{background:#edf3ef;white-space:nowrap}
.checks{min-width:570px}.checks th:first-child{width:31%}.checks td:nth-child(3),.checks td:last-child{width:28%;white-space:pre-wrap}
input{accent-color:var(--teal)}label,summary{cursor:pointer}label{display:inline-block;padding:5px 12px 5px 3px}
#diff:checked~details:not(.diff),#pending:checked~details:not(.pending),#absent:checked~details:not(.absent){display:none}
details{margin:10px 0;scroll-margin:10px}
summary{display:flex;align-items:center;gap:12px;padding:14px 18px}
summary::-webkit-details-marker{display:none}summary:hover .question{color:var(--teal);text-decoration:underline}
summary:after{content:"＋";color:var(--teal)}details[open]>summary:after{content:"−"}
details[open]>summary{border-bottom:1px solid var(--rule)}
.id{font-weight:600;color:var(--teal)}.question{flex:1;white-space:pre-wrap}
.tags{display:flex;flex-wrap:wrap;gap:5px}.tag{font-size:13px;white-space:nowrap;display:inline-block;padding:2px 8px;border-radius:5px}
.pass{color:#165d50;background:#e4f3eb}.fail{color:var(--red);background:#fce8e2}.review{color:#795719;background:#f8ecce}.muted{color:#526164;background:#edf1f2}
.content{padding:0 18px 14px}pre{white-space:pre-wrap;font:inherit;background:#f0f6f3;border-radius:8px;padding:12px;margin:0 0 14px}
@media(max-width:820px){.cards{grid-template-columns:repeat(2,minmax(0,1fr))}.card,.panel,summary,.content{padding:12px}summary{flex-wrap:wrap;gap:6px}.question{order:3;flex-basis:100%}.tags{margin-left:auto}h1{font-size:26px}td,th{padding:7px}}
`;

export function report(data) {
  if (!['dry', 'live'].includes(data.mode)) throw Error('未知的评测模式。');
  const dry = data.mode === 'dry';
  const title = dry ? '阅读伙伴 · 离线演练' : '阅读伙伴 · 真实模型评测';
  const { rows, usage } = data;
  const reuse = new Map();
  for (const row of rows) reuse.set(row.sha, (reuse.get(row.sha) ?? 0) + 1);
  const untested = rows.filter(missed).length;
  const flagged = (status) =>
    rows.filter((r) => !missed(r) && r.checks.some((c) => c.status === status)).length;
  const mode = dry
    ? '模拟规划和答复，未向外发送数据，未产生费用。'
    : '仅模型生成使用真实服务，工具访问均在本地模拟。';
  const usageNote = dry
    ? '模拟输入与输出'
    : usage.unknown
      ? `另有 ${esc(usage.unknown)} 次缺少用量`
      : '已知用量';
  const cost = dry ? '¥ 0' : Number.isFinite(usage.cost) ? '¥ ' + usage.cost.toFixed(6) : '用量缺失';
  return `<!doctype html><html lang="zh-Hans"><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title><style>${style}</style></head><body>
  <header><div><small>${dry ? '计划模型' : '模型'} ${esc(data.model)}</small><h1>${title}</h1>
  ${mode}每个输入单独冻结和运行，相同输入复用结果。规划与发言分别验证，后续轮次沿用预设前文。</div></header>
  <main>${data.stop ? '<div class="panel stop" role="status"><b>评测已停止</b> ' + esc(data.stop) + '</div>' : ''}
  <div class="cards">
    <div class="card"><small>真实模型请求</small><strong>${dry ? 0 : esc(data.calls)} 次</strong><small>计划 ${esc(data.planned)} 个不同输入</small></div>
    <div class="card"><small>输入 / 输出 token</small><strong>${dry ? '0 / 0' : esc(usage.input) + ' / ' + esc(usage.output)}</strong><small>${usageNote}</small></div>
    <div class="card"><small>${dry ? '演练费用' : '已知用量估算'}</small><strong>${cost}</strong><small>预算上限 ${esc(data.limit)} 元</small></div>
    <div class="card"><small>未测动作</small><strong>${untested} 条</strong><small>共 ${rows.length} 条动作记录</small></div>
  </div>
  ${dry ? '' : '<p><small>按峰时缓存未命中价估算，缺少用量的请求未计入。实际扣费以服务商账单为准。</small></p>'}
  ${baseline(data)}
  ${overview(rows)}
  <section><h2>逐条查看 <small>展开比对预期与观察</small></h2>
  <input type="radio" name="filter" id="all" checked><label for="all">全部 ${rows.length}</label>
  <input type="radio" name="filter" id="diff"><label for="diff">有差异 ${flagged('fail')}</label>
  <input type="radio" name="filter" id="pending"><label for="pending">待复核 ${flagged('review')}</label>
  <input type="radio" name="filter" id="absent"><label for="absent">未测 ${untested}</label>
  ${rows.map((row, i) => details(row, i, reuse.get(row.sha), dry)).join('')}
  </section>
  <footer>冻结清单 SHA-256 <code>${esc(data.digest)}</code></footer>
  </main></body></html>`;
}
