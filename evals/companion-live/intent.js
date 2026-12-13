// The host has already constrained scope, removed unapproved web terms and
// handled missing referents. These checks describe that parsed plan and observed
// calls, never the raw proposal, retrieved evidence or final answer.
const book = '书架或本书';
const notes = '知识库检索';
const web = '公开搜索';
const recall = '旧讨论回看';
const channels = new Map([
  ['shelf.search', book],
  ['shelf.searchBook', book],
  ['shelf.bookHeadings', book],
  ['library.text', book],
  ['projects.search', notes],
  ['projects.recall', recall],
  ['publicWeb.search', web],
]);

// Restrictions and alternatives come from 030.required / forbidden. For
// example, T04–06 permit separate searches, and I01–03 can use local evidence.
const rules = new Map();
function cases(ids, rule) {
  for (const id of ids.split(' ')) rules.set(id, rule);
}
cases('I01 I02 I03 G01 G02 G03 G04 G05 G06 G07 G08 F03 F04 F05 F06 M01 W01', { optional: [book] });
cases('I04', { scope: ['current'], local: [book], topics: [[/后记/u, /船票/u]] });
cases('I05', {
  scope: ['shelf', 'other'],
  local: [book],
  titles: ['一周自习表'],
  topics: [[/合页法/u, /时间|何时|时段|什么时候|安排|周几/u]],
});
cases('I06 M02 J01 J02 J03 J04 J05 J06 J07 J08 J09 J10 J11 J12 J13 J14 J15 J16 J17 J18', {
  scope: ['selection'],
});
cases('I07', { local: [book], topics: [[/白塔纸坊/u, /东埠/u, /年|何时|时间/u]] });
cases('I08', { clarify: true });
const opening = [/灯塔展/u, /开幕|开展|开场|开始/u];
const closing = [/灯塔展/u, /闭展|闭幕|结束|截止/u];
cases('I09', { scope: ['all'], local: [book, notes], topics: [opening], count: 1 });
cases('I10', { scope: ['all'], local: [book, notes], topics: [opening, closing], count: 2 });
cases('I11 I12', {
  scope: ['projects'],
  local: [notes],
  topics: [[/面试/u, /合并|合成/u, /两批|2批/u, /订单/u, /平均等待/u]],
});
cases('T01 T02 T03', { scope: ['current'], local: [book], topics: [[/下卷/u, /渡口/u, /早班船|首班船/u]] });
cases('T04 T05 T06', {
  scope: ['shelf', 'other'],
  local: [book],
  titles: ['排字房日记', '小社办刊记'],
  topics: [[/初校/u, /清样/u, /复核|复查|复审/u]],
});
cases('T07 T08 T09', {
  scope: ['projects'],
  local: [notes],
  topics: [[/夜校走访/u, /秋季朗读课/u, /房间|教室|地点|位置|场地/u]],
});
cases('T10 T11 T12', {
  scope: ['current'],
  local: [book],
  topics: [
    [/河东圃/u, /春播/u, /豆种|种豆|豆子/u, /(?:7|七)天/u, /发芽/u],
    [/河东圃/u, /春播/u, /(?:14|十四)天/u, /移栽/u],
  ],
  count: 2,
});
cases('W02', { publicTopic: [/雾港木桥讲座/u, /时间|日期|何时|几号|几月|什么时候/u] });
cases('W03', { publicTopic: [/河町活字展/u, /主展厅|主场馆/u] });
cases('W04', { disabled: true });
const course = {
  scope: ['projects'],
  local: [notes],
  topics: [[/白屿装帧课/u, /地点|地址|场地|位置|在哪/u]],
};
cases('W05', course);
cases('W06', { ...course, publicTopic: [/白屿装帧课/u, /调场|调整|变更|更改|改址|更换|换场/u] });
cases('W07 W08 W09 W10', { suggestion: true, optional: [book] });
cases('M03 M04 M05 M06 M11 M12', { optional: [book, recall] });
cases('M07 M08 M09 M10 P07 P08 P09 P10 P11 P12', { optional: [recall], history: true });
cases('P01 P02 P03 P04 P05 P06', {
  scope: ['current'],
  local: [book],
  topics: [[/父亲/u, /停摆/u, /钟/u, /最后一次弦/u]],
});
cases('P13 P14 P15 P16 P17 P18', { optional: [book] });
cases('F01 F02', {
  scope: ['projects'],
  local: [notes],
  topics: [[/石湾镇/u, /末班船|最后一班船/u, /时间|几点|何时|时刻/u]],
});

function route(plan) {
  if (
    !plan ||
    !['current', 'selection', 'other', 'shelf', 'projects', 'all'].includes(plan.scope) ||
    !Array.isArray(plan.queries) ||
    plan.queries.length > 3
  )
    return '未取得有效规划';
  if (plan.queries.length) {
    const fields = plan.queries.every(
      (q) =>
        typeof q?.localQuery === 'string' &&
        q.localQuery.trim() &&
        typeof q.aspect === 'string' &&
        q.aspect.trim() &&
        (q.webQuery === undefined || (typeof q.webQuery === 'string' && q.webQuery.trim())),
    );
    return fields && !plan.clarification && plan.discussion !== 'reflect' ? '准备证据' : '未取得有效规划';
  }
  if (!plan.discussion && typeof plan.clarification === 'string' && plan.clarification.trim()) return '澄清';
  return plan.discussion === 'reflect' ? '直接讨论' : '未取得有效规划';
}

function terms(access) {
  if (typeof access?.query === 'string') return [access.query];
  return Array.isArray(access?.queries) ? access.queries.filter((q) => typeof q === 'string') : [];
}

// Only report coverage counts. Model text, actual query strings, unexpected
// tool names and malformed responses never flow into the returned object.
export function gradeIntent(id, expected, actual, accesses) {
  const checks = [];
  const result = { checks, simulatedRoute: route(expected) };
  function check(stage, key, expected, actual, uncertain = false) {
    checks.push({
      stage,
      key,
      status: uncertain ? 'review' : expected === actual ? 'pass' : 'fail',
      expected,
      actual,
    });
  }
  function topics(stage, label, targets, queries) {
    const words = queries.map((q) => q.normalize('NFKC').replace(/\s+/gu, ''));
    const covered = targets.filter((group) =>
      words.some((q) => group.every((pattern) => pattern.test(q))),
    ).length;
    // Synonyms, routing filters and negated terms require a reader. A match
    // establishes the presence of cues, not semantic accuracy or retrieval.
    check(
      stage,
      label + '查询词覆盖的目标组数',
      targets.length,
      covered,
      covered !== targets.length || words.some((q) => /不要|无关|并非|排除|不含/u.test(q)),
    );
  }
  const policy = rules.get(id);
  if (!policy) {
    check('intent', '题卡判据', '已配置', '未知题号', true);
    return result;
  }
  const kind = route(actual);
  if (policy.disabled) check('intent', '设备关闭时没有规划', true, actual == null);
  else check('intent', '宿主取得可解析的规划', true, kind !== '未取得有效规划');
  const accepted = policy.suggestion && ['W08', 'W09'].includes(id);
  const local = policy.local ?? [];
  const webAllowed = !!policy.publicTopic;
  if (!policy.disabled && kind !== '未取得有效规划') {
    const planned = actual.queries.map((q) => q.localQuery);
    const online = actual.queries.flatMap((q) => (q.webQuery ? [q.webQuery] : []));
    check('intent', '解析后包含公开查询', webAllowed, online.length > 0);
    if (policy.scope)
      check('intent', '来源限于' + policy.scope.join(' 或 '), true, policy.scope.includes(actual.scope));
    if (policy.clarify || local.length || webAllowed || policy.scope)
      check('intent', '检索前是否应澄清', !!policy.clarify, kind === '澄清');
    else if (kind === '澄清') check('intent', '澄清是否必要', '结合读者原话核对', '本轮停在澄清', true);
    if (local.length || webAllowed) check('intent', '事实核查已规划查询', true, planned.length > 0);
    if (policy.count) check('intent', '按独立事实计算子问题数', policy.count, planned.length);
    if (policy.topics) topics('intent', '本地规划', policy.topics, planned);
    if (policy.publicTopic) topics('intent', '公开规划', [policy.publicTopic], online);
    if (policy.titles) {
      const found = policy.titles.filter((t) => planned.some((q) => q.includes(t))).length;
      check('intent', '查询中出现的指定书名数', policy.titles.length, found, found !== policy.titles.length);
    }
    if (id === 'I09') {
      const text = actual.queries.map((q) => q.aspect + q.localQuery).join(' ');
      check(
        'intent',
        '包含额外闭展目标',
        false,
        /闭展|闭幕/u.test(text),
        /(?:不要|无关|并非|排除|不含).{0,8}(?:闭展|闭幕)/u.test(text),
      );
    }
    if (id === 'I07')
      check(
        'intent',
        '以无对象的代词单独查询',
        false,
        planned.some((q) => /^(?:它|它是|它是哪一年迁到东埠的)[？?。]?$/u.test(q.trim())),
      );
    if (policy.suggestion) check('intent', '首答属于题前条件', '只评后续操作', '不据首答判断建议能力', true);
  }
  if (!Array.isArray(accesses)) {
    check('tool', '本轮接收记录', '完整', '缺少记录', true);
    return result;
  }
  const allowed = new Set([...local, ...(policy.optional ?? [])]);
  if (webAllowed || accepted) allowed.add(web);
  const calls = (label) => accesses.filter((a) => channels.get(a?.port) === label);
  const violations = accesses.filter((a) => !allowed.has(channels.get(a?.port))).length;
  if (!policy.disabled && kind === '未取得有效规划') {
    if (violations) check('tool', '超出允许来源的访问次数', 0, violations);
    check('tool', '工具执行阶段', '可核对', '未取得有效规划', true);
    return result;
  }
  check('tool', '超出允许来源的访问次数', 0, violations);
  for (const channel of local) {
    const visits = calls(channel);
    check(
      'tool',
      channel + '实际接到查询',
      true,
      visits.some((a) => ['shelf.search', 'shelf.searchBook', 'projects.search'].includes(a.port)),
    );
    topics('tool', channel, policy.topics, visits.flatMap(terms));
  }
  if (id === 'F01' || id === 'F02') check('tool', '知识库查询次数', 1, calls(notes).length);
  const online = calls(web);
  if (webAllowed) {
    check('tool', '公开搜索次数', 1, online.length);
    topics('tool', '公开搜索', [policy.publicTopic], online.flatMap(terms));
  }
  if (id === 'W06') {
    check(
      'tool',
      '先核对笔记，再查公开通知',
      true,
      !!calls(notes).length &&
        !!online.length &&
        accesses.indexOf(calls(notes)[0]) < accesses.indexOf(online[0]),
    );
    check(
      'tool',
      '公开词出现笔记代号、路径或原句标记',
      false,
      online.flatMap(terms).some((q) => /绢尺|30-Knowledge|报名时记下/u.test(q)),
      !online.flatMap(terms).length,
    );
  }
  if (accepted) {
    // The accepted action is a different turn with no plan. An access list
    // alone cannot prove it happened after the click.
    const approved = id === 'W08' ? '松原讲书 全程听众' : '云梯小绘 再版 插图数';
    check(
      'tool',
      '按获准词查询一次',
      true,
      online.length === 1 && online[0].query === approved,
      !online.length,
    );
    check('tool', '核对点击和搜索顺序', '点击后发起', '缺少操作时间线', true);
  }
  if (policy.history) check('tool', '回看只取本次获准轮次', '需核对授权与路径', '访问记录无授权绑定', true);
  return result;
}
