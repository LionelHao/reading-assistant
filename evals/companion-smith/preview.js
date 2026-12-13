import { createHash } from 'node:crypto';

// 本地文件直接打开即可核查。来自实验的内容始终通过文本节点展示。
function render() {
  const doc = globalThis.document;
  const byId = (id) => doc.getElementById(id);
  const { experiments, ...manifestFields } = JSON.parse(byId('manifest').textContent);
  const add = (parent, tag, text, className) => {
    const element = doc.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    parent.append(element);
    return element;
  };
  const raw = (parent, value) => {
    const element = add(parent, 'pre', JSON.stringify(value, null, 2));
    element.tabIndex = 0;
  };
  const inspect = (parent, title, value) => {
    const item = add(parent, 'details');
    add(item, 'summary', title);
    raw(item, value);
  };
  if (Object.keys(manifestFields).length) inspect(byId('fields'), '清单级字段', manifestFields);
  const search = byId('query');
  const experiment = byId('experiment');
  const status = byId('badcase');
  const entries = [];
  experiments.forEach(({ body, children, ...extra }, index) => {
    const { results, ...fields } = body;
    const label = '实验 ' + (index + 1);
    const version = fields.experiment_metadata?.version ?? fields.experiment_name;
    add(experiment, 'option', label + ' · ' + version).value = String(index);
    const card = add(byId('experiments'), 'article');
    add(card, 'small', label);
    add(card, 'h3', fields.experiment_name);
    add(card, 'p', fields.dataset_name, 'dataset');
    const scores = results.map(
      (result) => result.evaluation_scores?.find((score) => score.key === 'badcase')?.score,
    );
    const differences = scores.filter((score) => score === 1).length;
    const totalNodes = children.reduce((sum, child) => sum + child.nodes.length, 0);
    add(
      card,
      'p',
      results.length + ' 题 · ' + differences + ' 条差异 · ' + totalNodes + ' 个子节点',
      'stats',
    );
    inspect(card, '实验级字段', fields);
    if (Object.keys(extra).length) inspect(card, '实验附加字段', extra);
    results.forEach((result, position) => {
      const id = result.inputs.id;
      const score = scores[position];
      const state = score === 1 ? '1' : score === 0 ? '0' : 'unknown';
      const related = children.filter((child) => child.caseId === id);
      const count = related.reduce((sum, child) => sum + child.nodes.length, 0);
      const item = add(byId('results'), 'details', undefined, 'case');
      const summary = add(item, 'summary');
      add(summary, 'b', id);
      const name = add(summary, 'span', result.inputs.title, 'name');
      add(name, 'small', label + ' · ' + version);
      add(summary, 'span', count + ' 个子节点', 'nodes');
      add(
        summary,
        'span',
        state === '1' ? '有差异' : state === '0' ? '未标差异' : '缺少标记',
        'tag s' + state,
      );
      const columns = add(item, 'div', undefined, 'columns');
      const root = add(columns, 'div');
      add(root, 'h3', '本题原始正文');
      raw(root, result);
      if (related.length) {
        const branch = add(columns, 'div');
        add(branch, 'h3', '关联子节点');
        for (const child of related) raw(branch, child);
      }
      entries.push({ item, id, state, experiment: String(index) });
    });
  });
  function filter() {
    const needle = search.value.trim().toLowerCase();
    let visible = 0;
    for (const entry of entries) {
      entry.item.hidden =
        !entry.id.toLowerCase().includes(needle) ||
        (experiment.value !== '' && entry.experiment !== experiment.value) ||
        (status.value !== '' && entry.state !== status.value);
      if (!entry.item.hidden) visible++;
    }
    byId('count').textContent = visible + ' / ' + entries.length + ' 条结果';
    byId('empty').hidden = visible > 0;
  }
  search.addEventListener('input', filter);
  experiment.addEventListener('change', filter);
  status.addEventListener('change', filter);
  byId('reset').addEventListener('click', () => {
    search.value = experiment.value = status.value = '';
    filter();
  });
  filter();
}

const style = `
:root{--ink:#173737;--muted:#526c6c;--rule:#d5e0db;--teal:#135e54}
*{box-sizing:border-box}
body{margin:0;background:#f6f6f0;color:var(--ink);font:15px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
header{background:#153b3b;color:#fffcf1;padding:30px 0}
main,header>div{width:92%;max-width:1180px;margin:auto}main{padding:0 0 48px}
h1{font:600 32px/1.4 "Songti SC",serif;margin:6px 0 12px}h2{font-size:20px;margin:22px 0 10px}h3{font-size:16px;margin:6px 0}
p{margin:7px 0}small,.dataset,.nodes,output{color:var(--muted);font-size:13px}
header small{color:#b5d6cc;letter-spacing:.07em}code{color:#e2eee9}
#experiments,.columns{display:grid;gap:12px;grid-template-columns:repeat(3,minmax(0,1fr))}
article,.case,.boundary,#fields details{border-radius:12px;border:1px solid var(--rule);background:white}
article,.boundary,#fields details{padding:15px 18px}.boundary{margin-top:18px;border-left:4px solid #bf8029}
.stats{font-weight:600}#fields details{margin-top:12px}
summary{cursor:pointer;color:var(--teal);font-weight:550}summary:hover{color:#943e1b}
.filters{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:15px}
input,select,button{font:inherit;background:white;color:inherit;border:1px solid #b6c9c4;border-radius:7px;padding:7px 12px;max-width:100%}
input{width:150px}#experiment{width:350px}button{cursor:pointer}button:hover{background:#eef6f2}output{margin-left:auto}
.case{margin:9px 0}.case>summary{display:flex;gap:14px;align-items:center;padding:13px 17px}
.case>summary::-webkit-details-marker{display:none}.case>summary:after{content:'＋'}.case[open]>summary:after{content:'−'}
.case[open]>summary{border-bottom:1px solid var(--rule)}b{font-size:16px}.name{flex:1;font-weight:400;color:var(--ink)}.name small{display:block}
.tag{padding:2px 8px;border-radius:5px;font-size:13px;white-space:nowrap}
.s1{color:#a23723;background:#fce8e2}.s0{color:#165d50;background:#e4f3eb}.sunknown{color:#795719;background:#f8ecce}
.columns{grid-template-columns:repeat(2,minmax(0,1fr));padding:10px 16px}.columns>div:only-child{grid-column:1/-1}
pre{white-space:pre-wrap;overflow:auto;max-height:65vh;overflow-wrap:anywhere;background:#f2f5f3;padding:12px 14px;border-radius:8px;font:13px/1.6 ui-monospace,monospace}
.columns>div+div pre{background:#f8f5ed}
@media(max-width:840px){#experiments,.columns{grid-template-columns:1fr}h1{font-size:25px}.case>summary{flex-wrap:wrap;gap:8px;padding:12px}.name{order:2;flex-basis:100%}.nodes{margin-left:auto}.filters{gap:7px}.filters>*{flex:auto}#experiment{width:100%}.columns{padding:8px}}
`;

export function preview(payload, digest) {
  const json = JSON.stringify(payload).replaceAll('<', '\\u003c');
  const hash = String(digest).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const script = '(' + render.toString() + ')();';
  const integrity = createHash('sha256').update(script).digest('base64');
  return `<!doctype html><html lang="zh-Hans"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${integrity}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>阅读伙伴 · LangSmith 外发预览</title><style>${style}</style></head>
<body><header><div><small>仅本地预览 · 目标为 LangSmith 美国区</small>
<h1>阅读伙伴实验与差异补录</h1>
<p>本页不会上传数据或调用模型。只有确认本批内容、目的地与完整追踪范围（full）后，才可另行提交。</p>
<small>清单 SHA-256 <code>${hash}</code></small></div></header>
<main><noscript>请在本地浏览器中启用 JavaScript 查看清单。</noscript>
<div class="boundary">
<p><b>拟发送的内容</b> 包括合成原题、模拟评测与真实模型评测中已记录的输入输出、角色系统消息、判据和差异子节点。不含真实个人资料库、原始草稿或凭据。</p>
<p><b>记录边界</b> 缺失字段不补写。补录顺序不代表历史调用时间，独立验证的阶段之间不能推断因果。</p>
<p><b>回执后绑定</b> 仅节点关联 UUID、parent_run_id、dotted_order、会话定位和补录时间需在收到服务回执后绑定。</p>
</div>
<h2>实验范围</h2><div id="experiments"></div><div id="fields"></div>
<h2>逐题核对</h2>
<p><small>差异沿用原记录的 badcase 标记。未标差异仍可能包含未测或待复核项。展开一行即可核查完整正文与关联子节点。</small></p>
<div class="filters">
<input id="query" type="search" aria-label="题号" placeholder="题号，例如 I06">
<select id="experiment" aria-label="实验"><option value="">全部实验</option></select>
<select id="badcase" aria-label="差异"><option value="">全部标记</option><option value="1">有差异</option><option value="0">未标差异</option><option value="unknown">缺少标记</option></select>
<button type="button" id="reset">重置</button><output id="count" aria-live="polite"></output></div>
<div id="results"></div><p id="empty" hidden>没有符合条件的结果。</p></main>
<script id="manifest" type="application/json">${json}</script><script>${script}</script></body></html>`;
}
