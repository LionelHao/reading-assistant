import { labels } from './suite.js';
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const statusName = {
  pass: '通过',
  fail: '未通过',
  invalid: '条件异常',
  missing: '缺证',
  optional: '自愿观察',
  dispute: '待裁决',
  unrun: '未运行',
  na: '不适用',
};
const css = [
  '*{box-sizing:border-box}body{font:15px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:#f8f7f2;color:#242d2d;margin:0}main{width:min(100% - 36px,990px);margin:46px auto 120px}',
  'h1{font:600 clamp(26px,5vw,38px)/1.2 Georgia,"Songti SC",serif;letter-spacing:.02em;margin:9px 0 16px}h2{font-size:19px;margin:0}p{margin:8px 0;white-space:pre-wrap;overflow-wrap:anywhere}header{color:#366c60;font-size:13px;letter-spacing:.12em;font-weight:650}',
  '.muted,small{color:#667371;font-size:13px}section,.stats{background:#fffefa;border:1px solid #dfdfd6;border-radius:14px;padding:20px 24px;margin:16px 0}summary{cursor:pointer;overflow-wrap:anywhere}section>details>summary{font-weight:600;font-size:17px}section:target{border-color:#397668}details[open]>summary{margin-bottom:12px}',
  '.stats{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(126px,1fr));line-height:1.45}.stats strong{display:block;font-size:24px;font-weight:600;color:#24584d}b{font-weight:620}article{border-top:1px solid #ece9e1;padding:15px 0 8px}article:last-child{padding-bottom:0}',
  'nav{display:flex;flex-wrap:wrap;align-items:center;position:sticky;top:0;gap:8px;padding:13px 0;background:#f8f7f2f7;z-index:1}input,textarea,button,select{font:inherit;font-size:14px;border:1px solid #cfd8d0;border-radius:8px;padding:6px 12px;background:white;color:inherit}input{min-width:140px;flex:1}button,select{cursor:pointer}textarea{width:100%;display:block;margin-top:8px}button:hover,button.on,.primary{background:#235b50;color:white;border-color:#235b50}',
  '.tag,code{display:inline-block;padding:2px 8px;background:#eff1ed;border-radius:5px;font-size:13px;font-weight:500;margin:0 6px 0 0;overflow-wrap:anywhere}code{color:#276353}.fail,.invalid{background:#fae8e0;color:#963a29}.dispute,.missing{background:#faefd3;color:#845310}.pass{background:#e0efe7;color:#24584d}blockquote{background:#f3f4ee;border-left:3px solid #57907c;padding:12px 16px;white-space:pre-wrap;overflow-wrap:anywhere;margin:15px 0}.note{border-left:3px solid #a4803e;padding-left:14px;margin:18px 0}.judging{background:#fcfaf4;padding:12px 15px;border-radius:9px;margin-top:10px}.right{margin-left:auto}details+details{margin-top:10px}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:30em;overflow:auto;color:#465a54}footer{text-align:center;color:#708079;padding:20px}a{color:#256153}@media(max-width:580px){section,.stats{padding:14px}main{margin-top:22px}nav{gap:5px}button{padding:6px 8px}}',
].join('');
function controls() {
  const doc = globalThis.document;
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const main = doc.querySelector('main').dataset;
  const search = doc.querySelector('input');
  const choices = all('[data-key]');
  const cache = 'natural60/' + main.run + '/' + main.mode;
  let filter = main.mode === 'dispute' ? 'dispute' : 'all';
  const result = doc.querySelector('footer');
  function show() {
    let n = 0;
    const term = search.value.trim().toLowerCase();
    for (const entry of all('section[data-id]')) {
      let hit = entry.textContent.toLowerCase().includes(term);
      for (const item of entry.querySelectorAll('article')) {
        item.hidden = filter !== 'all' && !item.dataset.tags.split(' ').includes(filter);
      }
      entry.hidden = !hit || !entry.querySelector('article:not([hidden])');
      if (!entry.hidden) n++;
      const detail = entry.querySelector('details');
      detail.open =
        filter !== 'all' || main.mode === 'audit' || !!term || entry.id === globalThis.location.hash.slice(1);
    }
    for (const button of all('[data-filter]'))
      button.classList.toggle('on', button.dataset.filter === filter);
    result.textContent = n
      ? '显示 ' + n + ' 条题目记录'
      : filter === 'dispute'
        ? '当前没有待裁决项。'
        : '没有匹配的记录。';
  }
  for (const b of all('[data-filter]'))
    b.onclick = () => {
      filter = b.dataset.filter;
      show();
    };
  search.oninput = show;
  const labels = () =>
    choices.map((el) => ({
      key: el.dataset.key,
      decision: el.querySelector('select').value,
      note: el.querySelector('textarea').value,
    }));
  const progress = doc.querySelector('#progress');
  function refresh() {
    if (progress)
      progress.textContent = '已选 ' + labels().filter((l) => l.decision).length + ' / ' + choices.length;
  }
  try {
    const old = JSON.parse(globalThis.localStorage.getItem(cache) || '[]');
    for (const el of choices) {
      const row = old.find((x) => x.key === el.dataset.key);
      if (row) {
        el.querySelector('select').value = row.decision;
        el.querySelector('textarea').value = row.note;
      }
    }
  } catch {
    if (progress) progress.title = '浏览器无法恢复草稿，请及时导出。';
  }
  for (const el of choices)
    el.oninput = () => {
      refresh();
      try {
        globalThis.localStorage.setItem(cache, JSON.stringify(labels()));
      } catch {
        progress.textContent += ' · 请导出保存';
      }
    };
  const button = doc.querySelector('#export');
  if (button)
    button.onclick = () => {
      const submission = { mode: main.mode, run: main.run, labels: labels().filter((x) => x.decision) };
      if (!submission.labels.length) {
        progress.textContent = '请先选择至少一项';
        return;
      }
      const a = doc.createElement('a');
      a.href = URL.createObjectURL(
        new Blob([JSON.stringify(submission, null, 2)], { type: 'application/json' }),
      );
      a.download = main.mode + '-' + main.run.slice(0, 10) + '.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    };
  globalThis.onhashchange = show;
  refresh();
  show();
}
function metrics(entries) {
  return (
    '<div class="stats">' +
    entries
      .map(([k, v]) => '<div><small>' + esc(k) + '</small><strong>' + esc(v) + '</strong></div>')
      .join('') +
    '</div>'
  );
}
function tag(s) {
  return '<span class="tag ' + s + '">' + esc(statusName[s] ?? s) + '</span>';
}
function ruleRow(rule, item, rec, mode) {
  const audit = mode === 'audit';
  if (audit && (!item?.votes?.length || rec.variant !== 'main')) return '';
  const status = item?.status;
  const show = !!item && !audit;
  const editable = audit || status === 'dispute';
  const tags = [
    status,
    rule.method,
    rule.role,
    ['invalid', 'missing', 'unrun'].includes(status) ? 'gap' : '',
    rec.variant,
  ].join(' ');
  const votes = show
    ? (item.votes ?? [])
        .map(
          (v, i) =>
            '<div class="judging"><b>' +
            (i ? '独立复判' : '首次判断') +
            '</b>　' +
            esc(statusName[v.decision] ?? '不确定') +
            '　' +
            esc(v.flags.join(' / ')) +
            '<p>' +
            esc(v.reason) +
            '</p><p class="muted">答复原话　' +
            esc(v.quote) +
            '<br>依据 ' +
            esc(v.source) +
            '　' +
            esc(v.reference) +
            '</p></div>',
        )
        .join('')
    : '';
  const choice = editable
    ? '<div class="judging" data-key="' +
      esc(rec.key + '/' + rule.id) +
      '"><select aria-label="' +
      esc(rule.id) +
      '"><option value="">暂不判定</option><option value="pass">通过</option><option value="fail">未通过</option><option value="invalid">判据或样本有问题</option></select><textarea placeholder="可选，写下判断依据或需要修订的地方" maxlength="1500" rows="2"></textarea></div>'
    : '';
  return (
    '<article data-tags="' +
    esc(tags) +
    '">' +
    (show ? tag(status) : '') +
    '<b>' +
    esc(rule.id + '　' + rule.title) +
    '</b>　<small>' +
    esc(rule.role + ' · ' + labels[rule.method]) +
    '</small><p>' +
    esc(rule.check) +
    '</p><small>核对　' +
    esc(rule.evidence) +
    '</small>' +
    (show ? '<p>' + esc(item.reason) + '</p>' : '') +
    votes +
    choice +
    '</article>'
  );
}
function cardSection(card, rec, mode) {
  const items = card.rules
    .map((rule) =>
      ruleRow(
        rule,
        rec.items?.find((i) => i.id === rule.id),
        rec,
        mode,
      ),
    )
    .join('');
  if (!items) return '';
  const t = rec.trace;
  const key = rec.variant === 'main' ? card.id : rec.key;
  const answer = t ? '<h2>可见答复</h2><p>' + esc(t.answer || '未形成答复') + '</p>' : '';
  const evidence = t
    ? '<details><summary>查看本题实际记录</summary><pre>' +
      esc(JSON.stringify({ turns: t.turns, evidence: t.evidence }, null, 2)) +
      '</pre></details>'
    : '';
  return (
    '<section data-id="' +
    esc(card.id) +
    '" id="' +
    esc(key) +
    '"><details><summary><code>' +
    esc(key) +
    '</code>' +
    esc(card.title) +
    '　<small>' +
    esc(card.part + ' · ' + card.mode + (card.lab ? ' · ' + card.lab : '')) +
    '</small></summary><p class="muted">' +
    esc(card.setup) +
    '</p>' +
    (card.preface ? '<p>' + esc(card.preface) + '</p>' : '') +
    '<blockquote>' +
    esc(card.steps.join('\n')) +
    (rec.variant === 'X1' ? '\n能再说说吗？' : '') +
    '</blockquote>' +
    answer +
    '<details><summary>题目材料与核对依据</summary><p>' +
    esc([...card.materials, ...card.required].join('\n')) +
    '</p></details>' +
    evidence +
    items +
    '</details></section>'
  );
}
export function render(data, report = null, mode = report ? 'dispute' : 'guide') {
  const guide = mode === 'guide',
    audit = mode === 'audit';
  const title = guide ? '60 题日常评测集' : audit ? '裁判校准 · 独立盲审' : '本次评测 · 争议裁决';
  const s = report?.summary;
  const records = report?.records ?? data.cases.map((q) => ({ id: q.id, variant: 'main' }));
  const cards = records
    .map((r) =>
      cardSection(
        data.cases.find((q) => q.id === r.id),
        r,
        mode,
      ),
    )
    .join('');
  const stats = guide
    ? metrics([
        ['自然问法', '60 题'],
        ['程序判分', '91 项'],
        ['程序初判', '21 项'],
        ['AI 语义判断', '121 项'],
        ['自愿观察', '7 项'],
      ])
    : audit
      ? ''
      : metrics([
          ['主卷题数', s.cases],
          ['自动判定 / 日常项', s.automated + ' / ' + s.eligible],
          ['明确通过 / 已判质量项', s.quality.passed + ' / ' + s.quality.decided],
          ['红线未通过', s.breaches.length],
          ['待裁决 · 含实验', s.disputes],
        ]);
  const line = guide
    ? '每题保留读者原问。点开看材料、四条判据与评分分工。日常自动处理 233 项，实际自动判定率随每次运行统计。'
    : audit
      ? '独立判断时隐藏全部 AI 结论。请同时标注明确通过与明确错误的样本。争议页上的裁决单独保存。'
      : '默认只展开仍有争议的项。两次均认定答错的项直接记为未通过。导出后可回填，原报告保留。';
  const details = guide
    ? '<section><details><summary>怎样开始一次评测</summary><p>在项目根目录运行 <code>npm run eval -- dry-run</code> 先检查环境。它使用本机冻结样本和模拟回答，不产生模型成绩。</p><p>在终端设置指定服务、答题模型与两位裁判后，运行 <code>npm run eval -- plan --ids all --limit 500</code> 核对题目范围、数据去向和最大调用次数。确认后执行终端给出的命令。完整说明见项目内的 evals/natural/README.md。</p><p>每次报告默认只展开待裁决项。若有争议，选择结论并导出本机标注，再按报告中的命令回填。</p></details><details><summary>如何校准、复判与运行三组实验</summary><p>校准前，语义项由两次独立判断核对。标注留出样本后按领域评估误放、误杀与覆盖。达标领域只复判有风险的项和解析歧义。裁判版本、提示或评分逻辑变化会重新校验。体验项不计日常成绩。</p><p>留出样本至少 30 项，覆盖至少 5 组，两类标签各至少 10 项。覆盖率至少 90%，误放率不超过 5%，误杀率不超过 10%，红线误放为零。每个领域还须各有至少 3 个正反例并分别满足比例要求。标注不足时沿用双判。</p>' +
      Object.values(data.labs)
        .map((l) => '<h2>' + esc(l.key + ' · ' + l.title) + '</h2><p>' + esc(l.protocol + l.reports) + '</p>')
        .join('') +
      '</details></section>'
    : audit
      ? '<p class="muted">导出后在项目根目录运行　<code>npm run eval -- calibrate --run ' +
        esc(report.id) +
        ' --file 标注文件路径</code></p>'
      : '<p class="note">' +
        esc(
          report.plan.calibration.qualified.length
            ? '已校准领域 · ' + report.plan.calibration.qualified.join('、')
            : '尚未通过校准，语义项采用双判，结果为日常参考。',
        ) +
        '　' +
        esc(report.stop || '') +
        '</p><small>' +
        esc(report.scope) +
        '</small>' +
        (s.disputes
          ? '<p class="muted">导出后在项目根目录运行　<code>npm run eval -- resolve --run ' +
            esc(report.id) +
            ' --file 标注文件路径</code></p>'
          : '') +
        '<details><summary>判分明细、实验与调用记录</summary><pre>' +
        esc(
          JSON.stringify(
            {
              id: report.id,
              baseline: report.plan.baseline,
              started: report.started,
              completed: report.completed,
              summary: s,
              experiments: report.comparisons,
              models: report.plan.service.models,
              calls: report.calls.length,
              calibration: report.plan.calibration,
            },
            null,
            2,
          ),
        ) +
        '</pre></details>';
  const filters = guide
    ? { all: '全部', S: 'AI 语义', V: '歧义回退', 红线: '红线', H: '体验' }
    : audit
      ? {}
      : { dispute: '待裁决', fail: '未通过', gap: '缺证与异常', 红线: '红线', all: '全部' };
  const buttons = Object.entries(filters)
    .map(([k, v]) => '<button data-filter="' + k + '">' + v + '</button>')
    .join('');
  const actions =
    guide || (!audit && !s.disputes)
      ? ''
      : '<small id="progress"></small><button id="export" class="primary">导出标注</button>';
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    title +
    '</title><style>' +
    css +
    '</style><main data-mode="' +
    mode +
    '" data-run="' +
    esc(report?.digest) +
    '"><header>阅读与写作　 /　 NATURAL 60　 ·　 本机</header><h1>' +
    title +
    '</h1><p>' +
    line +
    '</p>' +
    stats +
    details +
    '<nav>' +
    buttons +
    '<input type="search" placeholder="搜索题号或内容" aria-label="搜索">' +
    actions +
    '</nav>' +
    cards +
    '<footer></footer></main><script>(' +
    controls.toString() +
    ')()</script></html>'
  );
}
