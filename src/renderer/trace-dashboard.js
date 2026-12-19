import {
  labelOf, modelTotals, numberOf, outcomeLabels, parseTraces, routeLabels, scopeLabels, summarizeTraces,
} from './trace-data.js';

const $ = name => document.getElementById('trace-' + name);
const dialog = $('dialog');
const modelDialog = $('model-dialog');
const captureControl = $('capture');
const modelTabs = [...$('model-tabs').querySelectorAll('button')];
const integer = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const date = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const maxImportBytes = 10 * 1024 * 1024;
const pageSize = 35;
let records = [];
let selected;
let page = 0;
let importedFile = null;
let loadId = 0;
let contentEnabled = false;
let inspection = 0;
let exchange;

const phaseLabels = {
  retrieval_intent: '理解检索意图和资料范围',
  web_answer: '根据本轮网页和原文作答',
  answer: '模型作答', query_rewrite: '改写检索词', after_supplement: '根据补查结果作答',
  after_retrieval: '根据检索结果作答', citation_gap: '补答漏引内容', archive_suggestion: '判断是否建议归档',
};
const reasonLabels = { weak_book_evidence: '初次证据偏弱', missing_group_citations: '分项回答缺少引用' };
const stopLabels = { stop: '正常结束', length: '达到输出上限', toolUse: '请求调用工具', error: '模型失败', aborted: '已取消' };
const toolLabels = { none: '直接作答', auto: '按需调用', search_reading_library: '检索资料', search_current_book: '检索本书' };
const messageRoles = { system: '系统提示', user: '用户消息', assistant: '助手消息', tool: '工具结果', developer: '开发者消息' };

function node(tag, className, content) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

function number(value) {
  return numberOf(value) === null ? '—' : integer.format(value);
}

function time(ms) {
  if (numberOf(ms) === null) return '—';
  return ms < 1000 ? Math.round(ms) + ' 毫秒' : (ms / 1000).toFixed(2) + ' 秒';
}

function routeName(record) {
  if (!record.route.route && record.models?.some(model =>
    ['agent.answer', 'agent.shared', 'agent.compress'].includes(model.promptId))) return '阅读讨论';
  return labelOf(routeLabels, record.route.route, '未记录路由');
}

function badge(outcome) {
  return node('span', 'trace-outcome trace-outcome-' + outcome, outcomeLabels[outcome]);
}

function metric(label, value, note) {
  const card = node('div', 'trace-metric');
  const data = node('dd', '', value);
  if (note) data.append(node('small', '', note));
  card.append(node('dt', '', label), data);
  return card;
}

function renderSummary() {
  const { completed, supplement, median, usage } = summarizeTraces(records);
  $('overview').replaceChildren(
    metric('问答轮次', number(records.length), `${number(completed)} 轮完成`),
    metric('耗时中位数', time(median), '从问答开始到结束'),
    metric('发生补查', number(supplement), records.length
      ? `占 ${Math.round(supplement / records.length * 100)}% 问答` : ''),
    metric('模型用量', number(usage.total), usage.calls === usage.reported
      ? `${number(usage.calls)} 次调用 · 输入与输出 token`
      : `${number(usage.reported)} / ${number(usage.calls)} 次调用报告完整用量`),
  );
}

function detailsForStep(step) {
  const a = step.attributes;
  const count = (key, label) => a[key] === undefined ? null : [label, number(a[key])];
  switch (step.name) {
    case 'reading.graph': {
      const nodes = { interpret: '理解检索意图', web_search: '查阅公开网页', web_answer: '汇总网页依据', route: '选择路径', clarification: '澄清资料', portable: '跨端检索', desktop: '桌面取证',
        answer: '首次回答', assess: '检查证据', tools: '执行工具', rewrite: '改写查询',
        supplement: '补检原文', repair: '检查漏引', grounded_answer: '依据补证回答', finalize: '检查最终答复' };
      return ['route', labelOf(nodes, a.node, '工作流步骤'), 'LangGraph', []];
    }
    case 'reading.intent':
      return ['route', '理解检索意图', labelOf(scopeLabels, a.scope), [count('queryCount', '子问题')]];
    case 'reading.route':
      return ['route', '确定检索范围', routeName({ route: a }), [
        ['范围', labelOf(scopeLabels, a.scope)], ['工具策略', labelOf(toolLabels, a.toolChoice, '—')],
        typeof a.externalAllowed === 'boolean' ? ['可检索其他资料', a.externalAllowed ? '是' : '否'] : null,
      ]];
    case 'reading.retrieval': {
      const scope = labelOf(scopeLabels, a.scope);
      const subtitle = numberOf(a.candidateCount) === null ? scope : `${scope} · ${number(a.candidateCount)} 条候选`;
      return ['retrieval', a.phase === 'supplement' ? '再次检索原文' : '检索原文', subtitle, [
        count('candidateCount', '候选原文'), count('queryCount', '子查询'),
        count('weakGroupCount', '低置信分组'), count('emptyGroupCount', '无证据分组'),
        count('shelfMatches', '书架命中'), count('projectMatches', '项目笔记命中'),
        a.incomplete === true ? ['阶段状态', '随问答结束而停止记录'] : null,
      ]];
    }
    case 'reading.model': {
      const { total } = modelTotals([a]);
      const status = labelOf(stopLabels, a.stopReason, '调用结果未记录');
      const subtitle = total === null ? status : `${status} · ${number(total)} token`;
      const title = a.promptId === 'agent.compress' ? '整理讨论历史'
        : a.promptId === 'agent.shared' ? '共同查阅资料' : labelOf(phaseLabels, a.phase, '调用模型');
      return ['model', title, subtitle, [
        typeof a.promptId === 'string' ? ['提示词', a.promptId + ' · v' + number(a.promptVersion)] : null,
        ['输入 token', number(a.inputTokens)], ['输出 token', number(a.outputTokens)],
        count('cacheReadTokens', '缓存命中 token'),
        numberOf(a.firstTextMs) !== null ? ['首字耗时', time(a.firstTextMs)] : null,
      ]];
    }
    case 'reading.supplement':
      return ['supplement', '触发补查', labelOf(reasonLabels, a.reason, '问答需要补充证据'), [count('groupCount', '待补分组')]];
    case 'reading.supplement_result':
      return ['supplement', '检查补查结果', a.hadNewEvidence === true ? '找到新增证据' : '未找到新增证据', []];
    case 'reading.retrieval_result':
      return ['retrieval', '合并检索候选', labelOf(scopeLabels, a.scope), [
        count('candidateCount', '初始候选'), count('retainedCount', '保留候选'),
      ]];
    case 'reading.retrieval_rejected':
      return ['warning', '跳过检索', '工具参数无效', []];
    case 'reading.chapter_coverage':
      return ['retrieval', '汇总章节证据', '整书主线', [
        count('chapterCount', '章节总数'), count('summarizedCount', '有摘要章节'), count('candidateCount', '候选原文'),
      ]];
    case 'reading.citations':
      return [a.unresolvedCount > 0 ? 'warning' : 'citations', '核对引用编号',
        numberOf(a.citedCount) ? `已匹配 ${number(a.resolvedCount)} / ${number(a.citedCount)}` : '本轮无引用编号', [
          count('candidateCount', '候选原文'), count('resolvedCount', '匹配到来源'), count('unresolvedCount', '未匹配'),
          count('groupsWithEvidence', '有证据分组'), count('groupsCited', '已引用分组'),
          a.truncated === true ? ['答案状态', '达到输出上限'] : null,
        ]];
    default:
      return ['route', '其他步骤', '', []];
  }
}

function contentBlock(label, value, meta) {
  const block = node('section', 'trace-content-block');
  const header = node('header');
  header.append(node('h3', '', label));
  if (meta) header.append(node('span', '', meta));
  block.append(header, node('pre', '', value));
  return block;
}

function showModelContent(tab) {
  if (!exchange) return;
  for (const button of modelTabs) button.setAttribute('aria-pressed', String(button.dataset.traceContent === tab));
  const view = $('model-content');
  const { requestBody, response } = exchange;
  if (tab === 'raw') {
    view.replaceChildren(contentBlock('发送的原始 JSON', requestBody));
  } else if (tab === 'messages') {
    const { messages } = JSON.parse(requestBody);
    view.replaceChildren(...messages.map(message => {
      const { role, content, tool_calls: calls, tool_call_id: callId } = message;
      const block = contentBlock(labelOf(messageRoles, role, '消息'),
        typeof content === 'string' ? content : content === null ? '' : JSON.stringify(content, null, 2), callId);
      if (calls?.length) block.append(node('pre', '', JSON.stringify(calls, null, 2)));
      return block;
    }));
  } else if (tab === 'response') {
    const blocks = [];
    if (response.text) blocks.push(contentBlock('输出文本', response.text));
    if (response.refusal) blocks.push(contentBlock('模型返回的拒答文本', response.refusal));
    if (response.reasoning) blocks.push(contentBlock('模型返回的推理字段', response.reasoning));
    if (!blocks.length) blocks.push(node('p', 'trace-empty', '该次响应没有正文。'));
    if (['error', 'aborted', 'length'].includes(response.stopReason)) {
      blocks.unshift(node('p', 'trace-content-notice', `${labelOf(stopLabels, response.stopReason)}，显示已收到的内容。`));
    }
    view.replaceChildren(...blocks);
  } else {
    view.replaceChildren(...(response.tools.length ? response.tools.map(call =>
      contentBlock(call.name || '工具名称未返回', call.argumentsJson || '没有收到参数。', call.id || `索引 ${call.index}`)
    ) : [node('p', 'trace-empty', '这次响应没有工具调用。')]));
  }
  view.scrollTop = 0;
}

async function openModelContent(step, record, title, facts) {
  const task = ++inspection;
  $('model-title').textContent = title;
  $('model-meta').textContent = [time(step.duration), ...facts.map(([key, value]) => `${key} ${value}`)].join(' · ');
  $('model-tabs').hidden = true;
  $('model-content').replaceChildren(node('p', 'trace-empty', '正在读取本机记录…'));
  modelDialog.showModal();
  try {
    const saved = await window.readingAssistant.readDiscussionModelContent(record.id, step.spanId);
    if (task !== inspection || !modelDialog.open) return;
    if (!saved) throw new Error('本机没有这次调用的完整内容。');
    exchange = saved;
    const toolTab = modelTabs.find(button => button.dataset.traceContent === 'tools');
    toolTab.textContent = `工具调用（${number(exchange.response.tools.length)}）`;
    showModelContent('messages');
    $('model-tabs').hidden = false;
  } catch (error) {
    if (task === inspection && modelDialog.open) {
      $('model-content').replaceChildren(node('p', 'trace-empty', error.message || '无法读取完整内容。'));
    }
  }
}

function renderStep(step, record) {
  const [kind, title, subtitle, pairs] = detailsForStep(step);
  const row = node('li', 'trace-step trace-step-' + (step.failed ? 'warning' : kind));
  const facts = pairs.filter(Boolean);
  const label = node('span', 'trace-step-label');
  label.append(node('strong', '', title), node('small', '', step.failed ? '阶段失败' : subtitle));
  const track = node('span', 'trace-track');
  track.setAttribute('aria-hidden', 'true');
  const bar = node('span', 'trace-bar' + (step.duration === null ? ' trace-marker' : ''));
  const percent = ms => Math.min(100, Math.max(0, ms / Math.max(1, record.duration) * 100));
  const offset = Math.max(0, step.start - record.start);
  const start = percent(offset);
  bar.style.left = start + '%';
  if (step.duration !== null) bar.style.width = percent(offset + step.duration) - start + '%';
  track.append(bar);
  const summary = node(facts.length ? 'button' : 'div', 'trace-step-summary');
  const timing = node('span', 'trace-step-time', step.duration === null ? '+' + time(offset) : time(step.duration));
  timing.title = '开始于 +' + time(offset);
  summary.append(label, track, timing);
  row.append(summary);
  if (step.name === 'reading.model' && step.hasContent) {
    summary.type = 'button';
    summary.setAttribute('aria-haspopup', 'dialog');
    summary.title = '查看发送内容、模型输出和工具参数';
    summary.addEventListener('click', () => void openModelContent(step, record, title, facts));
  } else if (facts.length) {
    summary.type = 'button';
    summary.setAttribute('aria-expanded', 'false');
    const more = node('dl', 'trace-step-facts');
    more.hidden = true;
    for (const [key, value] of facts) {
      const fact = node('div');
      fact.append(node('dt', '', key), node('dd', '', value));
      more.append(fact);
    }
    if (step.name === 'reading.model') {
      const contentFact = node('div');
      contentFact.append(node('dt', '', '完整内容'), node('dd', '', '本次未保存输入输出，开启记录后也无法补录。'));
      more.append(contentFact);
    }
    summary.addEventListener('click', () => {
      more.hidden = !more.hidden;
      summary.setAttribute('aria-expanded', String(!more.hidden));
    });
    row.append(more);
  }
  return row;
}

function renderDetail(record) {
  const detail = $('detail');
  if (!record) {
    detail.replaceChildren(node('p', 'trace-empty', '选择一条问答记录查看链路。'));
    return;
  }
  const heading = node('div', 'trace-detail-heading');
  const title = node('div');
  title.append(node('h3', '', routeName(record)), node('p', 'trace-id', record.id));
  heading.append(title, badge(record.outcome));
  const usage = modelTotals(record.models);
  const matched = numberOf(record.citations.resolvedCount);
  const cited = numberOf(record.citations.citedCount);
  const metrics = node('dl', 'trace-detail-metrics');
  metrics.append(
    metric('端到端耗时', time(record.duration), date.format(record.start)),
    metric('模型调用', number(usage.calls), usage.total === null ? '用量未报告' : `${number(usage.total)} token`),
    metric('引用编号匹配', cited === null ? '—' : `${number(matched)} / ${number(cited)}`,
      record.citations.unresolvedCount > 0 ? `${number(record.citations.unresolvedCount)} 个未匹配` : cited === 0 ? '本轮无引用编号' : ''),
  );
  const timelineHeader = node('div', 'trace-timeline-head');
  const axis = node('div', 'trace-axis');
  axis.append(node('span', '', '0'), node('span', '', time(record.duration / 2)), node('span', '', time(record.duration)));
  timelineHeader.append(node('h4', '', '执行时间线'), axis);
  const timeline = node('ol', 'trace-timeline');
  timeline.append(...record.steps.map(step => renderStep(step, record)));
  detail.replaceChildren(heading, metrics, timelineHeader, timeline);
  if (!record.steps.length) detail.append(node('p', 'trace-empty', '这一轮结束前没有记录到执行步骤。'));
  detail.scrollTop = 0;
}

function meetsFilter(record, filter) {
  if (filter === 'all') return true;
  if (filter === 'supplement') return record.supplement;
  if (filter === 'unresolved') return record.citations.unresolvedCount > 0;
  return record.outcome === filter;
}

function renderList(preserveSelection = true) {
  const search = $('search').value.trim().toLowerCase();
  const filter = $('filter').value;
  const visible = records.filter(record => meetsFilter(record, filter) &&
    (!search || [record.id, routeName(record), labelOf(scopeLabels, record.route.scope)]
      .some(value => value.toLowerCase().includes(search))));
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));
  page = Math.min(page, pages - 1);
  const rows = visible.slice(page * pageSize, (page + 1) * pageSize);
  selected = (preserveSelection && rows.find(record => record.id === selected?.id)) || rows[0];
  $('count').textContent = `${number(visible.length)} 条`;
  $('pages').hidden = pages === 1;
  $('page').textContent = `${page + 1} / ${pages}`;
  $('prev').disabled = page === 0;
  $('next').disabled = page + 1 >= pages;
  const list = $('list');
  list.replaceChildren(...rows.map(record => {
    const button = node('button', 'trace-record');
    button.type = 'button';
    if (record === selected) button.setAttribute('aria-current', 'true');
    const header = node('span', 'trace-record-top');
    header.append(node('strong', '', routeName(record)), badge(record.outcome));
    const meta = node('span', 'trace-record-meta');
    meta.append(node('span', '', date.format(record.start)), node('span', '', time(record.duration)));
    if (record.supplement) meta.append(node('span', 'trace-record-note', '有补查'));
    if (record.citations.unresolvedCount > 0) meta.append(node('span', 'trace-record-warning', '引用未匹配'));
    if (record.retry) meta.append(node('span', '', '重试'));
    button.append(header, meta);
    button.addEventListener('click', () => {
      list.querySelector('[aria-current]')?.removeAttribute('aria-current');
      button.setAttribute('aria-current', 'true');
      selected = record;
      renderDetail(record);
    });
    return button;
  }));
  list.scrollTop = 0;
  if (!rows.length) list.append(node('p', 'trace-empty', records.length ? '没有符合条件的记录。' : '暂无记录。完成一次阅读讨论，或打开已有的 JSONL。'));
  renderDetail(selected);
}

function notice(message) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

async function load(read, fileName = null, reset = false) {
  const task = ++loadId;
  notice('正在读取记录…');
  $('refresh').disabled = true;
  try {
    const { traces, skipped } = parseTraces(await read());
    if (task !== loadId) return;
    if (fileName && !traces.length) throw new Error('文件里没有可显示的问答追踪。请选择阅读助理生成的 JSONL。');
    importedFile = fileName;
    records = traces;
    $('source').textContent = fileName ? `已打开 ${fileName}` : '本机记录';
    $('local').hidden = !fileName;
    $('refresh').hidden = Boolean(fileName);
    if (reset) {
      $('search').value = '';
      $('filter').value = 'all';
      page = 0;
    }
    renderSummary();
    renderList(!reset);
    notice(skipped ? `已跳过 ${number(skipped)} 行无法读取的记录。` : '');
  } catch (error) {
    if (task === loadId) notice(error.message || '无法读取追踪记录。');
  } finally {
    if (task === loadId) $('refresh').disabled = false;
  }
}

function readLocal(reset = false) {
  return load(() => window.readingAssistant.readDiscussionTraces(), null, reset);
}

async function updateCapture(value) {
  captureControl.disabled = true;
  try {
    contentEnabled = value === undefined ? await window.readingAssistant.discussionContentStatus()
      : await window.readingAssistant.setDiscussionContentEnabled(value);
  } catch (error) {
    notice(error.message || '无法更新完整内容记录设置。');
  } finally {
    captureControl.checked = contentEnabled;
    captureControl.disabled = false;
  }
}

for (const button of document.querySelectorAll('[data-open-traces]')) {
  button.addEventListener('click', () => {
    dialog.showModal();
    void updateCapture();
    if (!importedFile) void readLocal();
  });
}
captureControl.addEventListener('change', () => void updateCapture(captureControl.checked));
$('model-close').addEventListener('click', () => modelDialog.close());
modelDialog.addEventListener('close', () => {
  inspection++;
  exchange = undefined;
  $('model-tabs').hidden = true;
  $('model-content').replaceChildren();
});
for (const button of modelTabs) {
  button.addEventListener('click', () => showModelContent(button.dataset.traceContent));
}
$('close').addEventListener('click', () => dialog.close());
$('refresh').addEventListener('click', () => void readLocal());
$('local').addEventListener('click', () => void readLocal(true));
$('import').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', () => {
  const file = $('file').files[0];
  $('file').value = '';
  if (!file) return;
  void load(async () => {
    if (file.size > maxImportBytes) throw new Error('所选 JSONL 超过 10 MiB，请打开单份追踪文件。');
    return [await file.text()];
  }, file.name, true);
});
for (const input of [$('search'), $('filter')]) {
  input.addEventListener('input', () => {
    page = 0;
    renderList(false);
  });
}
$('prev').addEventListener('click', () => { page--; renderList(false); });
$('next').addEventListener('click', () => { page++; renderList(false); });

renderSummary();
renderList();
