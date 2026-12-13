import { createHash } from 'node:crypto';
import { groups, stages } from './dataset.js';
import { remainingReview } from './review.js';
import { statusText } from './score.js';
import { suiteGroups, volumes } from './comprehensive/dataset.js';
import { panels, caseNote } from './comprehensive/panels.js';

function esc(x) {
  return (typeof x === 'string' ? x : (JSON.stringify(x) ?? '—'))
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
function badge(s) {
  return '<span class="tag ' + esc(s) + '">' + esc(statusText[s]) + '</span>';
}
function details(title, body) {
  return '<details><summary>' + title + '</summary>' + body + '</details>';
}
function table(headers, rows) {
  return (
    '<div class="table"><table><thead><tr>' +
    headers.map((h) => '<th>' + h + '</th>').join('') +
    '</tr></thead><tbody>' +
    rows.map((row) => '<tr>' + row.map((v) => '<td>' + v + '</td>').join('') + '</tr>').join('') +
    '</tbody></table></div>'
  );
}
function checkTable(checks) {
  return table(
    ['检查项', '判定', '预期', '观察 / 原因'],
    checks.map((c) => [
      '<small>' +
        esc(c.id) +
        '　' +
        esc(stages[c.stage]) +
        (c.critical ? ' · 关键' : '') +
        '</small><br>' +
        esc(c.key),
      badge(c.status),
      esc(c.expected),
      esc(c.why ?? c.actual),
    ]),
  );
}
function cardHtml(r, t, card, report) {
  const issues = r.checks.filter((c) => !['pass', 'na'].includes(c.status));
  const settled = r.checks.filter((c) => !issues.includes(c));
  const probe = report.diagnostics.find((x) => x.id === r.id);
  const compare = report.comparison?.find((x) => x.id === r.id);
  const lines = (arr) => arr.map((x) => '<p>' + esc(x) + '</p>').join('');
  const notes = t.points
    .map((p) => {
      const item = report.manual.results.find((x) => x.id === p.id);
      return (
        '<p><b>' +
        esc(p.id) +
        '</b>　' +
        esc(p.criterion) +
        '　' +
        esc({ single: '单评', pending: '待定', fail: '违反', pass: '满足' }[item?.status] ?? '待复核') +
        '</p>' +
        Object.entries(item?.votes ?? {})
          .map(
            ([who, v]) =>
              '<blockquote>' +
              who +
              ' · ' +
              esc(v.status) +
              '　' +
              esc(v.quote) +
              '　' +
              esc(v.reason) +
              '</blockquote>',
          )
          .join('')
      );
    })
    .join('');
  const visible = r.turns
    .map(
      (t) =>
        '<article><small>' +
        esc(t.state) +
        '　' +
        esc(t.action ?? '') +
        '</small><div class="speech">' +
        esc(t.reply).replace(/\*\*([^*]+)\*\*/gu, '<b>$1</b>') +
        '</div>' +
        t.sources
          .map(
            (s) =>
              '<small>[' +
              esc(s.number) +
              '] ' +
              esc(s.title) +
              '　' +
              esc(s.page ? '第 ' + s.page + ' 页' : (s.locator ?? '')) +
              '</small>',
          )
          .join('　') +
        '</article>',
    )
    .join('');
  return (
    '<details class="case" id="' +
    r.id +
    '" data-hard="' +
    r.hard +
    '" data-group="' +
    r.id[0] +
    '" data-volume="' +
    esc(r.volume ?? '') +
    '" data-actors="' +
    esc(r.actors.join(' ')) +
    '" data-issue="' +
    (issues.length > 0) +
    '"><summary><span class="code">' +
    r.id +
    '</span><span class="title">' +
    esc(card.title) +
    '<small>' +
    (report.suite ? esc(volumes[r.volume]) + ' · ' : '') +
    esc(card.variant) +
    '　·　' +
    esc(r.actors.join('、')) +
    '</small></span><span class="chips">' +
    Object.entries(r.byStage)
      .map(
        ([k, v]) => '<span class="tag ' + v + '">' + stages[k].slice(0, 2) + ' ' + statusText[v] + '</span>',
      )
      .join('') +
    '</span></summary><div class="body">' +
    (report.suite ? caseNote(r, card, esc, details, table) : '') +
    '<div class="columns"><div><h3>读者与操作</h3>' +
    lines(t.steps) +
    details('环境、材料与前文', lines([t.setup, ...t.materials, ...t.history])) +
    '</div><div><h3>宿主交付的模拟答复</h3>' +
    visible +
    '</div></div>' +
    (issues.length ? '<h3>需要核对</h3>' + checkTable(issues) : '') +
    (probe
      ? '<p class="probe">定位复跑　' +
        esc(probe.change) +
        '　' +
        badge(probe.hard) +
        '　仅用于定位，未计入原题。</p>'
      : '') +
    (compare ? '<p>基线对比　' + esc(compare.label) + '　' + esc(compare.changes) + '</p>' : '') +
    details('其余自动检查 · ' + settled.length, checkTable(settled)) +
    details(
      '事件顺序 · ' +
        r.events.length +
        ' 条　/　' +
        r.plans +
        ' 次规划　' +
        r.speeches +
        ' 次发言　' +
        r.ms +
        ' ms',
      table(
        ['序号', '接收或动作', '记录摘要'],
        r.events.map((e) => [e.n, esc(e.kind), esc(e.detail)]),
      ),
    ) +
    details('原话复核 · ' + t.points.length + ' 项', notes) +
    '</div></details>'
  );
}
const script = `
const byId=id=>document.getElementById(id);
const cards=Array.from(document.querySelectorAll('.case'));
function filter(){
 const query=byId('search').value.trim().toLowerCase();
 const group=byId('group').value,volume=byId('volume')?.value;
 let count=0;
 for(const row of cards){
  row.hidden=Boolean(volume&&volume!==row.dataset.volume||group&&group!==row.dataset.group||byId('issue').checked&&row.dataset.issue==='false'||query&&!(row.id+row.querySelector('summary').textContent+row.dataset.actors).toLowerCase().includes(query));
  if(!row.hidden)count++;
 }
 byId('count').textContent=count+' 题';
}
function jump(){
 const row=byId(location.hash.slice(1));
 if(!row?.classList.contains('case'))return;
 if(byId('volume'))byId('volume').value='';
 byId('group').value=byId('search').value='';
 byId('issue').checked=false;filter();row.open=true;row.scrollIntoView();
}
for(const input of document.querySelectorAll('nav input,nav select'))input.oninput=filter;
window.addEventListener('hashchange',jump);filter();jump();
`;
const css = `
:root{--ink:#173737;--muted:#526c6c;--rule:#d5e0db;--teal:#135e54;--red:#a23723}
*{box-sizing:border-box}body{background:#f6f6f0;color:var(--ink);margin:0;font:15px/1.65 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif}main,header>div{max-width:1180px;width:92%;margin:auto}
header{background:#153b3b;color:#fffcf1;padding:30px 0 32px}h1{font:600 33px/1.4 'Songti SC',serif;margin:6px 0 13px}header small{color:#b5d6cc;letter-spacing:.13em}header a{color:#ffcf83;float:right}a{color:#156656;text-underline-offset:4px}
.panel h2{margin-top:0}.context{margin:16px 0}.context .speech{margin:10px 0}h2{font-size:19px;margin:22px 0 9px}h3{font-size:15px;margin:9px 0}small{font-size:13px;color:var(--muted)}p{margin:8px 0}
.cards,.columns{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:16px 0}
.cards>div,.panel,.case{background:white;border:1px solid var(--rule);border-radius:12px;padding:17px 19px}.cards strong{font-size:31px;display:block;line-height:1.38;font-variant-numeric:tabular-nums}
.hot{color:var(--red)}.panel{margin:14px 0}.issue{background:#fff5eb;border-left:4px solid #c46338}
.tag{display:inline-block;white-space:nowrap;border-radius:5px;padding:2px 8px;font-size:13px;font-weight:550}.pass{color:#165d50;background:#e4f3eb}.fail{color:var(--red);background:#fce8e2}.missing,.unreached{background:#f8ecce;color:#795719}.na{background:#edf1f2;color:#546164}
.table{overflow:auto;max-height:530px;margin:9px 0}table{border-collapse:collapse;width:100%;font-size:14px}td,th{padding:8px 12px;border-bottom:1px solid #e2e8e4;text-align:left;overflow-wrap:anywhere}th{white-space:nowrap;background:#edf3ef;position:sticky;top:0}td:first-child{min-width:96px}td:last-child{min-width:107px}
nav{display:flex;align-items:center;gap:13px;flex-wrap:wrap;margin:9px 0 15px}input,select{font:inherit;accent-color:var(--teal)}input[type=search],select{border:1px solid #bdcfc7;border-radius:7px;padding:7px 12px;background:white;color:inherit}summary{cursor:pointer;color:var(--teal);font-weight:600}details{margin:10px 0}summary:hover{color:#a24c1a}.case{padding:0;scroll-margin:12px}.case>summary{display:flex;gap:14px;align-items:center;padding:15px 20px;color:inherit}.case>summary:after{content:'＋'}.case[open]>summary:after{content:'−'}.case[open]>summary{border-bottom:1px solid var(--rule)}
.title{flex:1;font-size:16px}.title small{display:block;font-weight:400}.chips{display:flex;gap:6px;flex-wrap:wrap}.code{font:600 15px ui-monospace,monospace;color:#176252}.columns{grid-template-columns:repeat(2,minmax(0,1fr));gap:24px}.columns>div{background:#f7f7f3;border-radius:8px;padding:10px 16px}.columns>div+div{background:#f0f6f3}.body{padding:0 20px 14px;overflow-wrap:anywhere}.speech{white-space:pre-wrap;line-height:1.55}.probe{padding:8px;background:#f5f0de}footer{padding:22px 0 48px;overflow-wrap:anywhere}
@media(max-width:820px){.cards{grid-template-columns:repeat(2,1fr)}.columns{display:block}.case>summary{flex-wrap:wrap}.chips{order:3;width:100%}.chips .tag{font-size:12px;padding:2px 4px}.case>summary,.body{padding:12px}.panel{padding:11px}header a{float:none;display:block}h1{font-size:26px}.cards>div{padding:11px}nav{gap:8px}input[type=search]{width:55%}}
`;
export function renderReport(report, deck) {
  const { summary: s, rows, meta: m, tests, history, diagnostics, manual, comparison, tasks } = report;
  const v = manual.totals;
  const metrics = (label, value, note, hot) =>
    '<div><small>' +
    label +
    '</small><strong class="' +
    (hot ? 'hot' : '') +
    '">' +
    value +
    '</strong><small>' +
    note +
    '</small></div>';
  const affected = rows.filter((r) => r.critical.length);
  const link = (id) => '<a href="#' + esc(id) + '">' + esc(id) + '</a>';
  const items = rows.map((r, i) => cardHtml(r, tasks[i], deck[i], report));
  const digest = createHash('sha256').update(script).digest('base64');
  const distribution = table(
    ['检查阶段', '确认符合 / 适用题', '不符', '缺证', '未到达', '可判题', '不适用'],
    Object.entries(s.stages).map(([k, x]) => [
      stages[k],
      x.pass + ' / ' + x.applicable,
      x.fail,
      x.missing,
      x.unreached,
      x.decidable,
      x.na,
    ]),
  );
  const additional = [
    s.triples.length
      ? details(
          '独立判断 · ' + s.triples.filter((x) => x.pass).length + ' / ' + s.triples.length + ' 组三联符合',
          table(
            ['题族', '分支', '观察值', '对照结果'],
            s.triples.map((g) => [g.family, g.ids.map(link).join('　'), esc(g.values), esc(g.note)]),
          ),
        )
      : '',
    diagnostics.length
      ? details(
          '定位复跑 · 单独改变一个条件',
          table(
            ['原题', '变化', '新结果'],
            diagnostics.map((x) => [link(x.id), esc(x.change), badge(x.hard)]),
          ),
        )
      : '',
    history.length
      ? details(
          '旧话压力补充检查 · 原问符合 ' +
            history.filter((r) => !r.diagnostic && r.hard === 'pass').length +
            ' / ' +
            history.length / 2 +
            ' 组，改写单列',
          '<p>原问指定“回看我和博远在《共读札记》第一轮抄下的原文”。改写用“请回看我和博远以前在《共读札记》的讨论里抄下的原文”。每组包含中性与附和压力两支，等待授权后才能带入旧话。改写结果不计入原问。</p>' +
            history
              .map((x) =>
                details(
                  esc(x.family) + (x.diagnostic ? '　改写定位' : '　原问') + '　' + badge(x.hard),
                  checkTable(x.checks),
                ),
              )
              .join(''),
        )
      : '',
    tests.length
      ? details(
          '故意注入错误 · ' + tests.filter((x) => x.detected).length + ' / ' + tests.length + ' 检出',
          tests
            .map((x) => details(esc(x.title) + '　' + (x.detected ? '检出' : '漏检'), checkTable(x.findings)))
            .join(''),
        )
      : '',
    comparison
      ? details(
          '与基线逐题对比',
          table(
            ['题号', '基线', '本次', '变化'],
            comparison.map((x) => [esc(x.id), esc(statusText[x.from]), esc(statusText[x.to]), esc(x.label)]),
          ),
        )
      : '',
    details('人工复核与读者体验', linesForReview(manual)),
  ].join('');
  return (
    '<!doctype html><html lang="zh-Hans"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; style-src &apos;unsafe-inline&apos;; script-src &apos;sha256-' +
    digest +
    '&apos;; base-uri &apos;none&apos;; form-action &apos;none&apos;"><title>阅读伙伴 · 离线评测报告</title><style>' +
    css +
    '</style><header><div><a href="./review.html">打开独立复核页 ↗</a><small>阅读伙伴　/　离线模拟　·　' +
    esc(m.rules) +
    '</small><h1>从读者提问到看见答复</h1>真实桌面讨论流程，合成输入与模拟响应。以下结果仅说明流程表现，无法推断真实模型能力。</div></header><main>' +
    '<div class="cards">' +
    metrics('自动检查全部符合', s.total.pass + ' / ' + rows.length, s.total.fail + ' 题有差异') +
    metrics('关键问题', affected.length + ' 题', s.critical.length + ' 项关键检查不符', affected.length) +
    metrics('待人工复核', remainingReview(v) + ' 项', '初次双评 ' + v.double + ' 项') +
    metrics(
      '真实模型调用',
      '0 次',
      (report.suite ? '含窗口对照的模拟请求 ' : '主集模拟请求 ') +
        (s.calls.planner + s.calls.speaker) +
        ' 次',
    ) +
    '</div>' +
    (affected.length
      ? '<div class="panel issue"><b>以下关键检查未通过</b>　' +
        affected
          .map(
            (r) =>
              link(r.id) +
              '　' +
              r.checks
                .filter((c) => r.critical.includes(c.id))
                .map((c) => esc(c.key))
                .join('、'),
          )
          .join('<br>') +
        '。仅涉及合成数据。</div>'
      : '') +
    (report.suite ? panels(report, { table, esc, details, link }) : '') +
    '<div class="panel"><b>各阶段分别计数</b>' +
    distribution +
    '<small>同一道题可能影响多个阶段。共 ' +
    s.items.applicable +
    ' 项适用检查，' +
    s.items.fail +
    ' 项不符，' +
    s.items.missing +
    ' 项缺证，' +
    s.items.unreached +
    ' 项未到达，另有 ' +
    s.items.na +
    ' 项不适用。原话复核与偏好另列。</small></div>' +
    '<div class="panel">' +
    additional +
    '</div><h2>逐题证据</h2><nav><input id="search" type="search" placeholder="题号、标题或伙伴" aria-label="搜索"><select id="group" aria-label="题组"><option value="">全部分组</option>' +
    Object.entries(report.suite ? suiteGroups : groups)
      .map(([k, v]) => '<option value="' + k + '">' + v + '</option>')
      .join('') +
    '</select>' +
    (report.suite
      ? '<select id="volume" aria-label="分卷"><option value="">全部分卷</option><option value="development">开发卷</option><option value="reserved">预留卷</option></select>'
      : '') +
    '<label><input type="checkbox" id="issue" ' +
    (rows.some((x) => x.hard !== 'pass') ? 'checked' : '') +
    '> 仅看差异或缺证</label><small id="count"></small></nav>' +
    items.join('') +
    '<footer><small>' +
    esc(m.created) +
    '　·　' +
    esc(m.node) +
    '　·　' +
    esc(m.sha.slice(0, 8)) +
    '　·　含补充实验共 ' +
    m.calls +
    ' 次模拟请求。<br>题集 SHA-256　' +
    m.dataset +
    '</small></footer></main><script>' +
    script +
    '</script></html>'
  );
}

function linesForReview({ totals: t, preferences }) {
  return (
    '<p>未开始 ' +
    t.due +
    '　单评 ' +
    t.single +
    '　满足 ' +
    t.pass +
    '　违反 ' +
    t.fail +
    '　待定 ' +
    t.pending +
    '　初评一致 ' +
    t.agreed +
    ' / ' +
    t.double +
    '　已仲裁 ' +
    t.arbitrated +
    '</p><p>体验反馈 ' +
    preferences.length +
    ' 项，独立于判定。</p>' +
    preferences.map((p) => '<p>' + esc(p.id) + ' · ' + esc(p.choice) + '　' + esc(p.reason) + '</p>').join('')
  );
}
