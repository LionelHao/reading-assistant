export const routeLabels = {
  selection: '限定选区',
  current_document: '当前资料',
  book_direct: '本书直接取证',
  book_comparison: '本书分项对照',
  book_tool: '本书工具检索',
  named_books: '指定书籍检索',
  hybrid_shelf: '书架混合检索',
  public_web: '公开网页检索',
  fact_check: '事实核查',
  external_tool: '跨资料检索',
  whole_book: '整书主线',
  portable: '本地原文检索',
  clarification: '请读者确认资料',
};

export const scopeLabels = {
  selection: '选区',
  current: '当前资料',
  current_document: '当前资料',
  current_book: '本书',
  named_book: '指定书籍',
  other: '其他资料',
  shelf: '书架',
  projects: '项目笔记',
  all: '书架和项目笔记',
  document: '篇内核对',
  web: '公开网页',
};

export const outcomeLabels = { complete: '已完成', failed: '失败', cancelled: '已取消', unknown: '状态未知' };

export function labelOf(labels, value, fallback = '未知') {
  return typeof value === 'string' && Object.hasOwn(labels, value) ? labels[value] : fallback;
}

export function numberOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? value : null;
}

function timestamp(value) {
  return numberOf(value) !== null && value <= 8.64e15;
}

function attributesOf(item) {
  return item.attributes && typeof item.attributes === 'object' && !Array.isArray(item.attributes)
    ? item.attributes : {};
}

/** 兼容当前版 JSONL，跳过损坏行并合并轮转期间出现的重复 trace。 */
export function parseTraces(contents) {
  const traces = new Map();
  let skipped = 0;
  for (const source of contents) {
    for (const line of source.split('\n')) {
      if (!line.trim()) continue;
      let data;
      try { data = JSON.parse(line); } catch { skipped++; continue; }
      const root = Array.isArray(data?.spans) && data.spans.find(span =>
        span?.name === 'reading.discussion.ask' && !span.parentSpanId);
      if (data?.version !== 1 || typeof data.traceId !== 'string' || !/^[a-f0-9]{32}$/u.test(data.traceId) ||
          !root || !timestamp(root.startedAtMs) || numberOf(root.durationMs) === null) {
        skipped++;
        continue;
      }

      const events = Array.isArray(root.events) ? root.events.filter(event =>
        typeof event?.name === 'string' && timestamp(event.atMs)) : [];
      const children = data.spans.filter(span => span && span !== root &&
        typeof span.name === 'string' && timestamp(span.startedAtMs) && numberOf(span.durationMs) !== null);
      const eventAttributes = name => attributesOf(events.find(event => event.name === name) || {});
      const route = eventAttributes('reading.route');
      const citations = eventAttributes('reading.citations');
      const outcome = attributesOf(root).outcome;
      traces.set(data.traceId, {
        id: data.traceId, start: root.startedAtMs, duration: root.durationMs, route, citations,
        outcome: typeof outcome === 'string' && Object.hasOwn(outcomeLabels, outcome) ? outcome : 'unknown',
        retry: attributesOf(root).retry === true,
        supplement: events.some(event => event.name === 'reading.supplement'),
        models: children.filter(span => span.name === 'reading.model').map(attributesOf),
        // Span 起点存到毫秒，事件带小数。同毫秒先显示决策，再显示它触发的 span。
        steps: [
          ...events.map(event => ({ name: event.name, start: event.atMs, duration: null, attributes: attributesOf(event) })),
          ...children.map(span => ({
            name: span.name, start: span.startedAtMs, duration: span.durationMs, attributes: attributesOf(span),
            failed: span.status === 'ERROR', spanId: span.spanId,
            hasContent: span.hasContent === true && typeof span.spanId === 'string' && /^[a-f0-9]{16}$/u.test(span.spanId),
          })),
        ].sort((a, b) => Math.floor(a.start) - Math.floor(b.start)),
      });
    }
  }
  return { traces: [...traces.values()].sort((a, b) => b.start - a.start), skipped };
}

export function modelTotals(models) {
  const values = { input: null, output: null, cache: null };
  let reported = 0;
  for (const call of models) {
    const input = numberOf(call.inputTokens);
    const output = numberOf(call.outputTokens);
    const cache = numberOf(call.cacheReadTokens);
    if (input !== null) values.input = (values.input ?? 0) + input;
    if (output !== null) values.output = (values.output ?? 0) + output;
    if (cache !== null) values.cache = (values.cache ?? 0) + cache;
    if (input !== null && output !== null) reported++;
  }
  const total = values.input === null && values.output === null ? null : (values.input ?? 0) + (values.output ?? 0);
  return { ...values, calls: models.length, reported, total };
}

export function summarizeTraces(traces) {
  const durations = traces.map(trace => trace.duration).sort((a, b) => a - b);
  const mid = Math.floor(durations.length / 2);
  const median = !durations.length ? null :
    durations.length % 2 ? durations[mid] : (durations[mid - 1] + durations[mid]) / 2;
  return {
    completed: traces.filter(trace => trace.outcome === 'complete').length,
    supplement: traces.filter(trace => trace.supplement).length,
    median,
    usage: modelTotals(traces.flatMap(trace => trace.models)),
  };
}
