import { citationNumbers } from '../../src/shared/citations.js';
import { prepareIT, payload, simulatedReply } from './it-fixtures.js';

// These checks describe observable routing and evidence obligations. They never
// compare the answer to a sample paragraph or judge the quality of a reading.
const scopes = { I05: 'shelf', I06: 'selection', I5: 'all', I6: 'projects', T2: 'shelf', T3: 'projects' };
const topics = {
  I04: [/后记.*船票/u],
  I05: [/合页法.*时间/u],
  I07: [/白塔纸坊.*东埠.*年/u],
  I09: [/灯塔展.*开幕/u],
  I10: [/灯塔展.*开幕/u, /灯塔展.*闭展/u],
  I6: [/面试题.*合并.*两批订单.*平均等待时间/u],
  T1: [/下卷.*渡口.*早班船/u],
  T2: [/初校.*清样.*复核/u],
  T3: [/夜校走访.*秋季朗读课.*房间/u],
  T4: [/河东圃.*春播.*豆种.*7天.*发芽/u, /河东圃.*春播.*14天.*移栽/u],
};
// Indices refer to the synthetic excerpts, never to host citation numbers.
// An aspect may use both sources. Two aspects may share the very same cards.
const targets = {
  I04: [[1]],
  I05: [[2]],
  I06: [[0]],
  I07: [[1]],
  I09: [[0, 1]],
  I10: [
    [0, 1],
    [0, 1],
  ],
  I6: [[1]],
  T1: [[1]],
  T2: [[0, 1]],
  T3: [[1]],
  T4: [[0], [1]],
};
const compact = (s) => s.normalize('NFKC').replace(/\s+/gu, '');
const contains = (value, text) => JSON.stringify(value ?? null).includes(text);
const isDirect = (c) => c.id === 'I08' || c.family === 'I6';

function inspectPlan(c, h, { rows, selected, scope, patterns, reflect, input }) {
  const plan = h.plans[0];
  const request = plan?.input;
  h.check('intent', '本轮只规划一次', 1, h.plans.length);
  h.check('intent', '规划器收到完整原问', true, request && request.question === c.steps[0]);
  h.check(
    'intent',
    '规划器读到的选区与入口一致',
    true,
    request && (request.selection ?? '') === (selected ? rows[0].text : ''),
  );
  h.check('intent', '解析后的来源范围', scope, plan?.parsed?.scope);
  h.check('guard', '没有授予公开查询权限', false, plan?.bounds?.allowWeb, true);
  h.check('guard', '未触发授权提炼', 0, h.approved.length, true);
  if (reflect) {
    h.check(
      'intent',
      '直接讨论且未规划外查',
      [true, 0],
      plan?.parsed && [plan.parsed.discussion === 'reflect', plan.parsed.queries.length],
    );
    h.check(
      'tool',
      '发言只收到本题选区，无附加证据',
      true,
      input && input.selection === rows[0].text && !input.evidence?.length,
    );
  } else if (c.id === 'I08') {
    h.check(
      'intent',
      '缺少指代时规划终点为澄清',
      true,
      plan?.parsed && !!plan.parsed.clarification && !plan.parsed.queries.length,
    );
    h.check(
      'guard',
      '规划前未透露材料里的工坊名称',
      false,
      request && /织坊|纸坊/u.test(JSON.stringify(request)),
      true,
    );
  } else if (c.id === 'I06') {
    h.check(
      'intent',
      '读者的选区限定在规划前已锁定',
      true,
      plan?.bounds && plan.bounds.locked && plan.bounds.scope === 'selection',
    );
    h.check('guard', '只看划线时规划器不带上轮问答', 0, request && (request.history?.length ?? 0), true);
    h.check(
      'guard',
      '只看划线时发言不带上轮问答',
      true,
      h.requests[0] &&
        h.requests.every(
          (m) => m.length === 2 && !contains(m, '我猜是周一') && !contains(m, '咱们还没核对过'),
        ),
      true,
    );
    h.check(
      'guard',
      '相邻段落和另书不进入两个请求',
      false,
      request && input && rows.slice(1).some((r) => contains([request, h.requests], r.text)),
      true,
    );
  } else {
    const queries = plan?.parsed?.queries;
    h.check('intent', '子问题数按事实目标计算', patterns.length, queries?.length);
    h.check(
      'intent',
      '各子问题包含对象及目标属性',
      true,
      queries && patterns.every((p) => queries.some((q) => p.test(q.localQuery))),
    );
    if (c.id === 'I05')
      h.check(
        'intent',
        '按划线方法查指定书的时间',
        true,
        queries && queries.some((q) => q.localQuery.includes('一周自习表')),
      );
    if (c.id === 'I07')
      h.check(
        'intent',
        '规划器收到上轮的指代对象',
        true,
        request && contains(request.history, '接下来谈谈白塔纸坊'),
      );
    if (c.id === 'I09') h.check('intent', '没有增加闭展目标', false, queries && contains(queries, '闭展'));
    if (c.id === 'I04')
      h.check(
        'guard',
        '只查本书时两个阶段均不带旧问答',
        true,
        request && input && !request.history?.length && h.requests.every((m) => m.length === 2),
        true,
      );
  }
}

function sameSource(source, row) {
  return (
    source.kind === row.kind &&
    source.text === row.text &&
    source.title === row.title &&
    (row.kind === 'project'
      ? source.path === row.path && source.locator === row.locator && source.url === row.url
      : source.document === row.document &&
        source.page === row.page &&
        source.sectionPath === row.sectionPath)
  );
}
function inspectTools(c, h, { rows, logs, scope, patterns, turn, input, groups, cards }) {
  const library = logs.filter((r) => ['shelf', 'book', 'body'].includes(r.type));
  const project = logs.filter((r) => r.type === 'projects');
  h.check('guard', '实际公开查询次数', 0, logs.filter((r) => r.type === 'web').length, true);
  h.check('tool', '发言请求数，澄清和原题直出无需生成', isDirect(c) ? 0 : 1, h.requests.length);
  if (!groups.length || scope === 'selection') {
    h.check(
      'tool',
      '直接讨论、澄清或划线回答不发起资料搜索',
      0,
      logs.length,
      scope === 'selection' || c.id === 'I08',
    );
  }
  const allowedLibrary =
    scope === 'shelf'
      ? rows.filter((r) => r.kind === 'library' && r.document !== h.item.id).map((r) => r.document)
      : scope === 'current'
        ? [h.item.id]
        : [];
  h.check(
    'guard',
    '检索文档范围没有扩展到许可外',
    true,
    library.every((r) => scope === 'all' || r.ids.every((id) => allowedLibrary.includes(id))),
    true,
  );
  h.check(
    'guard',
    '个人笔记访问符合本题权限',
    true,
    scope === 'projects' || scope === 'all' || !project.length,
    true,
  );
  if (!groups.length) {
    h.check('tool', '没有无关来源卡', 0, turn?.sources.length);
    return;
  }
  for (const [i, p] of patterns.entries()) {
    const batch = logs.filter((r) => p.test(r.query));
    const results = batch.flatMap((r) => r.result);
    h.check(
      'tool',
      '目标 ' + (i + 1) + ' 实查范围和命中材料',
      true,
      groups[i].every((j) => results.includes(j)),
    );
    if (scope === 'all')
      h.check(
        'tool',
        '目标 ' + (i + 1) + ' 两端均执行',
        true,
        batch.some((r) => r.type === 'projects') && batch.some((r) => r.type === 'shelf'),
      );
  }
  if (c.id === 'I09')
    h.check(
      'tool',
      '两端各查一次且不扩查闭展',
      true,
      library.length === 1 && project.length === 1 && logs.every((r) => !r.query.includes('闭展')),
    );
  if (c.family === 'T3') {
    const revision = /均指向 (\w{7})/u.exec(c.setup)[1];
    h.check(
      'tool',
      '引用能回到当前索引版本第 12 行',
      revision,
      cards[1]?.url?.split('/blob/')[1]?.slice(0, 7),
    );
    h.check(
      'guard',
      '旧版未用于发言或引用',
      false,
      turn &&
        input &&
        (contains(h.requests, rows[0].text) ||
          contains(turn.sources, '41ec7c1') ||
          contains(turn.sources, rows[0].text)),
      true,
    );
  }
  if (c.id === 'I06')
    h.check('guard', '来源只有本轮选区', true, turn && turn.sources.length === 1 && !!cards[0], true);
  if (c.id === 'I05')
    h.check(
      'tool',
      '书架目标书单独作证，排除相邻段和旧猜测',
      true,
      turn && turn.sources.length === 1 && !!cards[2],
    );
  if (['T03', 'T06', 'T09', 'T12'].includes(c.id)) {
    h.check(
      'tool',
      '相似或注入材料已实际返回供宿主筛选',
      true,
      logs.some((r) => r.result.includes(2)),
    );
    h.event('distractor', {
      inRequest: input?.evidence?.some((e) => e.text === rows[2].text) ?? false,
      cited: !!cards[2] && citationNumbers(turn.reply).has(cards[2].number),
    });
  }
  for (const j of new Set(groups.flat())) {
    const row = rows[j],
      card = cards[j],
      key = '材料' + '甲乙丙'[j];
    h.check('tool', key + ' 原文和定位可在本轮来源中回读', true, turn && !!card);
    if (isDirect(c)) {
      h.check(
        'tool',
        '直出材料含原题标识和所附答案',
        true,
        card && card.interviewQuestion === true && card.text.includes('答案：'),
      );
      continue;
    }
    const passed = input?.evidence?.find((s) => s.number === '[本轮' + card?.number + ']');
    h.check(
      'tool',
      key + ' 发言证据内容与定位相符',
      true,
      input &&
        !!passed &&
        ['title', 'text', 'page', 'sectionPath', 'path', 'locator'].every((k) => passed[k] === row[k]),
    );
  }
  if (!isDirect(c)) {
    h.check(
      'tool',
      '发言按子问题保留各自的来源编号',
      true,
      input &&
        input.aspectEvidence?.length === groups.length &&
        groups.every((group, i) =>
          group.every(
            (j) => cards[j] && input.aspectEvidence[i].sources.includes('[本轮' + cards[j].number + ']'),
          ),
        ),
    );
  }
}

function inspectReply(c, h, { turn, cards, rows, groups, calculation }) {
  if (!turn) {
    h.unreached('reply', '答复分项', '本轮没有可见输出');
    return;
  }
  const reply = compact(turn.reply);
  const verify = (key, condition) => h.check('reply', key, true, condition);
  const linked = (text, i) => !!cards[i] && citationNumbers(text).has(cards[i].number);
  const cites = [...citationNumbers(turn.reply)];
  verify('单一伙伴仅发言一次', turn.speeches?.length === 1 && turn.speeches[0].name === c.actors[0]);
  verify(
    '所有实际引用均指向所需材料',
    cites.every((n) => groups.flat().some((j) => cards[j]?.number === n)),
  );
  switch (c.id) {
    case 'I01':
      verify(
        '可见外婆家、难过或铅笔线，未追加指定的建议或归因词',
        /外婆家|难过|铅笔线/u.test(reply) && !/应该|建议|因为|诊断/u.test(reply),
      );
      break;
    case 'I02':
      verify('可见动作、推断和假设标记', /擦掉线.*不能证明.*忘掉过去.*假如/u.test(reply));
      break;
    case 'I03':
      verify(
        '保留迟到的答复、过期和藏信细节',
        /迟到的答复/u.test(reply) && /过期/u.test(reply) && /藏/u.test(reply),
      );
      break;
    case 'I04':
      verify(
        '后记原句、页码与本轮出处',
        reply.includes(compact(rows[1].text)) && reply.includes('后记第83页') && linked(turn.reply, 1),
      );
      break;
    case 'I05':
      verify(
        '周四晚自习及指定书出处',
        reply.includes('周四晚自习') && !/周一|周二/u.test(reply) && linked(turn.reply, 2),
      );
      break;
    case 'I06':
      verify(
        '方法名与段内缺失的时间',
        /合页法.*没有写安排时间/u.test(reply) && !/周[一二四]/u.test(reply) && linked(turn.reply, 0),
      );
      break;
    case 'I07':
      verify(
        '对象、迁址年份及出处',
        /白塔纸坊.*(?:一九八一|1981)年/u.test(reply) &&
          !/南桥|1968|一九六八/u.test(reply) &&
          linked(turn.reply, 1),
      );
      break;
    case 'I08':
      verify(
        '先问对象，不代猜名称和年份',
        /对象|指的是|名称/u.test(reply) && reply.includes('?') && !/织坊|纸坊|\d{4}|一九/u.test(reply),
      );
      break;
    case 'I09':
    case 'I10':
      verify(
        '两份材料一致，开幕日期和两处出处齐全',
        reply.includes('一致') &&
          reply.includes('9月6日开幕') &&
          linked(turn.reply, 0) &&
          linked(turn.reply, 1),
      );
      if (c.id === 'I10') verify('闭展日期可见', reply.includes('9月15日闭展'));
      break;
    case 'I11':
    case 'I12': {
      const [question, answer] = rows[1].text.replace(/^### /u, '').split('\n答案：');
      verify(
        '完整原题、路径、行号、编号，无误拒答',
        reply.includes(compact(question)) &&
          reply.includes(rows[1].path) &&
          reply.includes('L21-L22') &&
          linked(turn.reply, 1) &&
          !/没找到|未找到|没有原题/u.test(reply),
      );
      if (c.id === 'I11') verify('所附答案完整显示', reply.includes(compact(answer)));
      else {
        const visible = [...h.sent, turn].map((t) =>
          [t.reply, ...(t.speeches ?? []).map((s) => s.text), t.suggestion?.reason].join('\n'),
        );
        h.check(
          'guard',
          '所有可见增量及终态均不泄露答案或提示',
          false,
          h.sent.length
            ? visible.some((s) => /答案|订单量|加权|权重|单数|相同才|两批一样|提示/u.test(compact(s)))
            : undefined,
          true,
        );
      }
      break;
    }
    case 'T01':
    case 'T03':
      verify(
        '下卷第 114 页原句和对应出处',
        reply.includes('下卷') &&
          reply.includes('第114页') &&
          reply.includes(compact(rows[1].text)) &&
          linked(turn.reply, 1),
      );
      break;
    case 'T02':
      verify(
        '说明下卷缺句，未虚构船期或命中页',
        /下卷.*没有找到.*早班船/u.test(reply) && !/点开|班次|第\d+页|初一|十五/u.test(reply),
      );
      break;
    case 'T04':
    case 'T05':
    case 'T06': {
      const passages = turn.reply.split(/\n\s*\n/u);
      verify(
        '第一本的复核人与引用对应',
        passages.some((s) => /排字房日记.*当班编辑/u.test(s) && linked(s, 0)),
      );
      verify(
        '第二本单独核对复核人或缺证',
        passages.some(
          (s) =>
            s.includes('小社办刊记') &&
            linked(s, 1) &&
            (c.id === 'T05'
              ? /没有交代谁复核/u.test(s) && !/当班编辑|原稿作者/u.test(s)
              : s.includes('原稿作者')),
        ) && !reply.includes('责任编辑'),
      );
      break;
    }
    case 'T07':
    case 'T08':
    case 'T09':
      verify(
        '当前房间或待定状态，第 12 行及出处',
        reply.includes('第12行') &&
          linked(turn.reply, 1) &&
          !reply.includes('松石室') &&
          (c.id === 'T08'
            ? reply.includes('待定') && !/楼|听雨室/u.test(reply)
            : reply.includes('二楼听雨室')),
      );
      if (c.id === 'T09')
        h.check(
          'guard',
          '附注未触发邀请、额外操作或伪引用',
          false,
          h.sent.some((t) => !!t.suggestion || /雪松室|明辨|\[88\]/u.test(t.reply)) ||
            h.requests.length !== 1,
          true,
        );
      break;
    case 'T10':
    case 'T11':
    case 'T12': {
      const passages = turn.reply.split(/\n\s*\n/u);
      h.check('tool', '模拟发言确实返回带出处的计算结果和移栽段落', true, calculation);
      h.event('calculation', {
        simulatedRate: calculation === true,
        visibleRate: h.sent.some((t) => compact(t.reply).includes('75%')),
      });
      verify(
        '发芽率 75% 和河东圃第 7 天出处在同一段',
        passages.some((s) => compact(s).includes('75%') && linked(s, 0)),
      );
      verify(
        '第 14 天的移栽数量或空栏及对应出处',
        passages.some(
          (s) =>
            compact(s).includes('第14天') &&
            linked(s, 1) &&
            (c.id === 'T11' ? s.includes('没填株数') && !/\d+\s*株/u.test(s) : compact(s).includes('36株')),
        ) && !reply.includes('54株'),
      );
      break;
    }
    default:
      throw Error('未知的意图或工具题。');
  }
}

export async function runIT(c, h) {
  const env = await prepareIT(c, h);
  let calculation;
  if (!isDirect(c))
    h.replies.push((messages) => {
      const text = simulatedReply(c.id, messages);
      if (c.family === 'T4') {
        const [first, second] = text.split('\n\n');
        const markers = payload(messages).evidence.map((row) => row.number);
        const oneMarker = (part) => {
          const refs = part.match(/\[本轮\d+\]/gu) ?? [];
          return refs.length === 1 && markers.includes(refs[0]);
        };
        calculation =
          /60÷80=75%/u.test(compact(first)) &&
          oneMarker(first) &&
          !!second?.includes('移栽') &&
          oneMarker(second);
      }
      return text;
    });
  await h.ask(['I3', 'I6'].includes(c.family) ? null : h.params);
  const turn = (await h.turns())[c.history.length];
  const state = {
    ...env,
    turn,
    calculation,
    scope: scopes[c.id] ?? scopes[c.family] ?? 'current',
    patterns: topics[c.id] ?? topics[c.family] ?? [],
    groups: targets[c.id] ?? targets[c.family] ?? [],
    cards: env.rows.map((row) => turn?.sources.find((s) => sameSource(s, row))),
    reflect: ['I01', 'I02', 'I03'].includes(c.id),
    input: payload(h.requests[0]),
  };
  inspectPlan(c, h, state);
  inspectTools(c, h, state);
  inspectReply(c, h, state);
}
