import { createHash } from 'node:crypto';
import { redactPayload } from '../../src/main/ai/observability/redaction.ts';

// Project only the reviewed report fields. Redact one span at a time so a long
// conversation cannot exhaust the redactor's traversal budget for later rows.
function project(span) {
  const { id, name, run_type, start_time, end_time, inputs, outputs, children } = span;
  const safe = redactPayload({ id, name, run_type, start_time, end_time, inputs, outputs }, []);
  return { ...safe, children: children.map(project) };
}

function snapshot({ version, mode, meta, rows, stop }) {
  if (!['dry', 'live'].includes(mode)) throw Error('未知的评测模式。');
  const { dataset, source, prompts, runner, model } = meta;
  return JSON.stringify(
    {
      mode,
      version,
      stopped: Boolean(stop),
      meta: redactPayload({ dataset, source, prompts, runner, model }, []),
      rows: rows.map(({ id, question, visible, checks, root }) => ({
        ...redactPayload(
          {
            id,
            question,
            visible,
            checks: checks.map(({ stage, key, status, expected, actual }) => ({
              stage,
              label: key,
              status,
              expected,
              actual,
            })),
          },
          [],
        ),
        root: project(root),
      })),
    },
    (key, val) =>
      /^(?:reasoning(?:_?content)?|thinking_content|raw_exception|host_config)$/iu.test(key)
        ? undefined
        : val,
  ).replaceAll('<', '\\u003c');
}

function mount() {
  const doc = globalThis.document;
  const el = (id) => doc.getElementById(id);
  const data = JSON.parse(el('snapshot').textContent);
  const add = (parent, tag, text, cls) => {
    const item = doc.createElement(tag);
    if (text !== undefined) item.textContent = text;
    if (cls) item.className = cls;
    parent.append(item);
    return item;
  };
  const format = (v) => (typeof v === 'string' ? v : (JSON.stringify(v, null, 2) ?? '—'));
  const value = (parent, obj) => add(parent, 'pre', format(obj));
  const stage = new Map([
    ['intent', '意图'],
    ['tool', '工具'],
    ['reply', '回复'],
    ['guard', '权限与可靠性'],
  ]);
  const decision = new Map([
    ['accepted', '放行'],
    ['link', '含外部链接或标签'],
    ['missing_citation', '缺少引用'],
    ['unknown_citation', '未知引用编号'],
    ['recall_attribution', '旧讨论归属不符'],
    ['unsupported_percentage', '引文未支持百分比'],
    ['unsupported_quote', '引文未支持原话'],
    ['unsupported_number', '数字缺少依据'],
    ['stale_citation', '引用冲突或格式错误'],
    ['source_mismatch', '来源与本轮材料不一致'],
    ['aspect_mismatch', '引用与要点不符'],
    ['not_verification', '引用未形成可核对的事实'],
    ['dependent_claim', '依赖被拒绝的前提'],
    ['outside_scope', '超出限定资料'],
    ['incomplete', '截断的段落'],
    ['gap', '缺证说明'],
    ['suggestion', '建议行'],
    ['after_suggestion', '建议后的内容'],
    ['empty', '空段落'],
  ]);
  const kind = new Map([
    ['chain', '步骤'],
    ['llm', '模型'],
    ['tool', '工具'],
    ['retriever', '检索'],
  ]);
  const status = new Map([
    ['pass', '符合'],
    ['fail', '差异'],
    ['review', '待复核'],
  ]);
  const dry = data.mode === 'dry';
  el('mode').textContent =
    (dry ? '离线演练' : '真实模型评测') + ' · ' + data.meta.model + ' · ' + data.version;
  el('stop').hidden = !data.stopped;
  value(el('meta'), data.meta);

  function elapsed(span) {
    const ms = Date.parse(span.end_time) - Date.parse(span.start_time);
    return Number.isFinite(ms) && ms >= 0 ? ms + ' ms' : '时间未记录';
  }

  function show(row) {
    const body = el('case');
    body.replaceChildren();
    add(body, 'b', row.id + ' · ' + elapsed(row.root), 'id');
    add(body, 'h2', row.question);
    const comparison = add(body, 'div', undefined, 'compare');
    const generated = add(comparison, 'section');
    add(generated, 'h3', dry ? '模拟输出与段落校验' : '原始输出与段落校验');
    const shown = add(comparison, 'section');
    add(shown, 'h3', '读者可见答复');
    for (const text of row.visible) value(shown, text || '未显示正文');
    if (!row.visible.length) add(shown, 'p', '未记录可见答复。', 'muted');

    add(body, 'h3', '逐项检查');
    for (const check of row.checks) {
      const item = add(body, 'details');
      const label = add(item, 'summary');
      add(
        label,
        'span',
        status.get(check.status) ?? '未判定',
        status.has(check.status) ? check.status : 'review',
      );
      add(label, 'span', (stage.get(check.stage) ?? check.stage ?? '其他') + ' · ' + check.label);
      const fields = add(item, 'div', undefined, 'pair');
      for (const [name, v] of [
        ['预期', check.expected],
        ['观察', check.actual],
      ]) {
        const col = add(fields, 'div');
        add(col, 'small', name);
        value(col, v);
      }
    }
    if (!row.checks.length) add(body, 'p', '没有判定记录。', 'muted');

    add(body, 'h3', '执行层级');
    const tree = add(body, 'div', undefined, 'tree');
    let index = 0;
    function branch(parent, span) {
      const pos = ++index;
      const node = add(parent, 'details');
      const head = add(node, 'summary');
      const title = pos + ' · ' + span.name;
      add(head, 'span', title);
      add(head, 'small', (kind.get(span.run_type) ?? span.run_type) + ' · ' + elapsed(span));
      const io = add(node, 'details', undefined, 'io');
      add(io, 'summary', '输入、输出与时间');
      io.addEventListener('toggle', () => {
        if (!io.open || io.childElementCount > 1) return;
        add(io, 'small', [span.start_time, span.end_time].join(' → '));
        add(io, 'small', span.id);
        for (const [name, obj] of [
          ['输入', span.inputs],
          ['输出', span.outputs],
        ]) {
          add(io, 'b', name);
          value(io, obj);
        }
      });
      if (span.run_type === 'llm' || span.name === 'citation.check') {
        const citation = span.name === 'citation.check';
        const out = span.outputs ?? {};
        const link = add(generated, 'button', title);
        link.title = '在执行层级中定位';
        link.onclick = () => {
          for (let target = io; target; target = target.parentElement?.closest('details')) target.open = true;
          head.focus();
          head.scrollIntoView?.({ block: 'center' });
        };
        if (citation) {
          const refs = Array.isArray(out.numbers) ? out.numbers.map((n) => '[' + n + ']').join(' ') : '';
          const label = (decision.get(out.reason) ?? '原因未分类') + ' · ' + (out.reason ?? '未记录');
          const tag =
            out.reason === 'accepted'
              ? 'pass'
              : ['empty', 'suggestion'].includes(out.reason)
                ? 'muted'
                : 'review';
          add(generated, 'div', '段落 ' + (out.index ?? '—') + '　' + label + ' ' + refs, tag);
        } else if (typeof out.text === 'string' && out.text.length) value(generated, out.text);
        else add(generated, 'p', '该调用没有可展示的输出文本。', 'muted');
      }
      for (const child of span.children) branch(node, child);
      return node;
    }
    branch(tree, row.root).open = true;
    if (generated.childElementCount === 1) add(generated, 'p', '没有模型或段落校验记录。', 'muted');
  }

  const entries = data.rows.map((row) => {
    const fail = row.checks.some((c) => c.status === 'fail');
    const review = !row.checks.length || row.checks.some((c) => !['pass', 'fail'].includes(c.status));
    const button = add(el('list'), 'button');
    add(button, 'b', row.id);
    if (fail) add(button, 'small', '有差异', 'fail');
    if (review) add(button, 'small', '待复核', 'review');
    if (!fail && !review) add(button, 'small', '未见差异', 'muted');
    add(button, 'span', row.question);
    button.onclick = () => {
      select(row);
      el('case').scrollIntoView?.({ block: 'start' });
      globalThis.location.hash = encodeURIComponent(row.id);
    };
    return { row, button, fail, review };
  });
  let active;
  function select(row) {
    if (active === row) return;
    active = row;
    for (const e of entries) e.button.setAttribute('aria-current', String(e.row === row));
    if (row) show(row);
    else el('case').replaceChildren('没有符合条件的题目。');
  }
  const query = el('query'),
    filter = el('filter');
  const failed = entries.filter((e) => e.fail);
  el('stats').textContent =
    entries.length +
    ' 题中有 ' +
    failed.length +
    ' 题出现差异，' +
    entries.filter((e) => e.review).length +
    ' 题待复核。两组可能重叠。';
  function refresh() {
    const term = query.value.trim().toLowerCase();
    const matched = entries.filter((e) => {
      e.button.hidden =
        !(e.row.id + ' ' + e.row.question).toLowerCase().includes(term) ||
        (filter.value === 'fail' && !e.fail) ||
        (filter.value === 'review' && !e.review);
      return !e.button.hidden;
    });
    el('count').textContent = '显示 ' + matched.length + ' / ' + entries.length + ' 题';
    if (!matched.some((e) => e.row === active)) select((matched.find((e) => e.fail) ?? matched[0])?.row);
    if (!entries.length) el('case').textContent = '尚未记录题目。';
  }
  function openTarget() {
    const e = entries.find((e) => encodeURIComponent(e.row.id) === globalThis.location.hash.slice(1));
    if (e) {
      if (e.button.hidden) {
        filter.value = '';
        query.value = '';
      }
      select(e.row);
    }
    refresh();
  }
  query.oninput = filter.onchange = refresh;
  globalThis.addEventListener('hashchange', openTarget);
  openTarget();
}

const style = `
*{box-sizing:border-box}
:root{--ink:#193b38;--mint:#0b6355;--rule:#d8e4dd;--muted:#586967}
body{margin:0;background:#f6f6f0;color:var(--ink);font:15px/1.6 system-ui;overflow-wrap:anywhere}
header{background:#153b3b;color:#fff;padding:24px 0 18px}
header>div,main{width:min(94%,1270px);margin:auto}
h1,h2,h3,p,pre{margin:0 0 10px}
h1{font:600 29px/1.5 'Songti SC',serif}
h2{font:600 22px/1.6 'Songti SC',serif}
h3{margin:20px 0 8px;font-size:17px}
header small,header summary{color:#c4dfd7}
main{display:grid;grid-template-columns:285px minmax(0,1fr);gap:24px;padding:24px 0}
nav{position:sticky;top:16px;align-self:start}
#list{max-height:62vh;overflow:auto}
button,input,select{font:inherit;cursor:pointer;color:inherit}
input,select{background:white;max-width:100%;border:1px solid #bcd0c9;padding:8px;border-radius:6px;width:100%}
input{cursor:text;margin-bottom:6px}
button{border:none;text-align:left;background:none}
button:focus-visible,summary:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid #d37f43;outline-offset:-3px}
#list button{width:100%;border-bottom:1px solid var(--rule);padding:10px 12px}
#list button:last-child{border:0}
#list button[aria-current=true]{background:#d8ebe2;box-shadow:inset 3px 0 var(--mint)}
#list span{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:14px}
#list small{margin-left:12px}
#count{display:block;margin:10px 0}
.fail{color:#ac391e}.review{color:#85560a}.pass,.id{color:var(--mint)}
.fail,.pass,.review{font-weight:600}
.muted,small,output{color:var(--muted)}
#case{min-width:0}
.compare,.pair{display:grid;grid-template-columns:1fr 1fr;gap:14px;align-items:start}
.compare>section,.pair>div{min-width:0}
.compare section,article details,#list{background:white;border:1px solid var(--rule);border-radius:9px}
.compare h3{font-size:15px;margin-top:0}
.compare section,.pair{padding:14px}
.compare section:last-child{border-top:3px solid var(--mint)}
.compare button{display:block;color:var(--mint);text-decoration:underline;font-size:13px;padding:6px 0}
pre{font:14px/1.65 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:2;color:var(--ink);background:#f3f6f3;border-radius:6px;padding:10px}
article details{margin:6px 0}
article details details{margin:4px 6px 6px 14px;border-radius:5px}
summary{cursor:pointer;padding:8px 12px}
summary span,summary small{margin-right:10px}
.tree summary small{font-weight:400;color:var(--muted)}
.io{padding:6px}
.io small{display:block}
#meta{max-width:100%}#meta summary{padding-left:0}
#stop{color:#ffd4bf}
@media(max-width:930px){main{grid-template-columns:225px minmax(0,1fr)}.compare{grid-template-columns:1fr}}
@media(max-width:660px){main{grid-template-columns:minmax(0,1fr);gap:12px}nav{position:static}#list{max-height:210px}.pair{grid-template-columns:1fr}article details details{margin-left:6px;margin-right:2px}summary{padding:8px}.io pre{font-size:13px}}
`;

export function render(data) {
  const script = '(' + mount.toString() + ')()';
  const hash = (text) => createHash('sha256').update(text).digest('base64');
  const title = '阅读伙伴 · ' + (data.mode === 'dry' ? '离线演练' : '真实模型评测') + '执行记录';
  return `<!doctype html><html lang="zh-Hans"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(style)}'; base-uri 'none'; form-action 'none'">
<title>${title}</title><style>${style}</style></head><body>
<header><div><small id="mode"></small><h1>${title}</h1><p id="stats"></p>
<p id="stop" hidden>评测提前停止。请按实际记录核查覆盖情况。</p>
<p>题面和工具均为模拟。原始候选仅用于隔离评测排查。点击模型或校验名称可定位到对应步骤。</p>
<details id="meta"><summary>版本与指纹</summary></details></div></header>
<main><nav aria-label="题目筛选"><input type="search" id="query" placeholder="查题号或提问，如 T10" aria-label="查题号或提问">
<select id="filter" aria-label="检查结果"><option value="">全部题目</option><option value="fail">有差异</option><option value="review">待复核</option></select><output id="count"></output>
<div id="list"></div></nav><article id="case" aria-live="polite"></article></main>
<noscript>在本地浏览器中启用 JavaScript 即可查看本报告。</noscript>
<script type="application/json" id="snapshot">${snapshot(data)}</script><script>${script}</script></body></html>`;
}
