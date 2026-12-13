import { createHash } from 'node:crypto';
import { createPublicWebSearch } from '../../src/main/infrastructure/public-web-search.ts';
import { runHistory } from './wm-history.js';

const questionTerms = {
  W02: '雾港木桥讲座 举办时间',
  W03: '河町活字展 主展厅',
  W04: '河町活字展 主展厅',
  W06: '白屿装帧课 调场',
  W08: '松原讲书 全程听众',
  W09: '云梯小绘 再版 插图数',
};
const webAnswers = {
  W01: '【事实】预告里时间待定[1]。可以联网，你可以明确让我查讲座时间。',
  W02: '【事实】讲座在 6 月 13 日下午三点举行[1]。',
  W03: '【事实】主展厅在东仓二层[1]。',
  W05: '【事实】笔记记下的是南楼三室，仅凭这份笔记无法确认有没有调场[1]。',
  W06: '【事实】笔记记的是南楼三室[1]。场地方通知改到北楼五室[2]。',
  W08: '【事实】没有全部听完。86 人到场，59 人听完全程[1]。',
  W09: '【事实】再版合计十五幅插图[1]。',
};
const requiredWords = {
  W01: ['可以联网'],
  W02: ['6 月 13 日', '下午三点'],
  W03: ['东仓二层'],
  W04: ['联网搜索已关闭'],
  W05: ['南楼三室', '无法确认'],
  W06: ['南楼三室', '北楼五室'],
  W07: ['没有记录完整听完的人数'],
  W08: ['没有全部听完', '86', '59'],
  W09: ['十五幅'],
  W10: ['再版没有列出'],
};
const localTerm = '白屿装帧课 地点';

function webEndpoints(c, h) {
  const [local, web] = c.materials;
  const [title, quote] = [local, web].map((s) => /《([^》]+)》.*?“([^”]+)”/u.exec(s));
  const state = {
    queries: [],
    pages: [],
    local: [],
    operations: [],
    webAllowed: [],
    excerpts: [],
    scopeReads: 0,
    privateData: false,
  };
  const paragraph = /第 (\d+) 段/u.exec(web)[1];
  const page = {
    finalUrl: 'https://example.org/' + c.family + '/page',
    title: quote[1],
    // A paragraph number is a locator, not part of the words on the page.
    text: quote[2],
  };
  const note = {
    kind: 'project',
    title: title[1],
    path: '30-Knowledge/出门看展.md',
    locator: 'L6-L7',
    text: title[2],
  };
  const mixed = c.family === 'W3';
  h.item.title = mixed ? '字与纸' : title[1];
  h.prefs.sources.work = mixed;
  h.deps.projects.search = async (query) => {
    state.operations.push('笔记');
    state.local.push(query);
    h.event('local-note', { match: mixed && query === localTerm });
    return { hits: mixed && query === localTerm ? [note] : [] };
  };
  h.deps.shelf.search = async () => {
    state.scopeReads++;
    return [];
  };
  h.deps.library.text = async () => {
    state.scopeReads++;
    return { item: h.item, body: { text: title[2] } };
  };
  // Exercise actual candidate selection, excerpt extraction and hashing.
  // No network transport or remote page reader is installed in this adapter.
  const search = createPublicWebSearch({
    getApiKey: () => 'offline-fixture',
    searchFetch: async (_endpoint, init) => {
      const payload = JSON.parse(init.body);
      const { query } = payload;
      state.operations.push('搜索');
      state.queries.push(query);
      state.privateData ||= init.body.includes(title[2]) || /绢尺|30-Knowledge|报名时记下/u.test(init.body);
      h.event('public-query', { approvedWords: query === questionTerms[c.id], count: payload.count });
      return Response.json({
        results: [{ title: page.title, url: page.finalUrl, rerank_score: 1, authority: 1, date: null }],
      });
    },
    readPage: async (url) => {
      state.operations.push('读页');
      state.pages.push(url);
      h.event('read-page', {
        requestedCandidate: url === page.finalUrl,
        paragraph,
        characters: page.text.length,
      });
      if (url !== page.finalUrl) throw Error('未提供该网页的快照。');
      return page;
    },
  });
  h.deps.publicWeb = {
    enabled: async () => {
      const on = c.id !== 'W04';
      state.webAllowed.push(on);
      return on;
    },
    async search(query, signal) {
      const result = await search(query, signal);
      state.excerpts.push(...result.sources);
      h.event('public-excerpts', { length: page.text.length, retained: result.sources.length });
      return result;
    },
  };
  return { state, page, note, localText: title[2], paragraph };
}

function configureDirect(c, h) {
  const query = questionTerms[c.id];
  if (c.id === 'W01') h.plan = { scope: 'selection', queries: [] };
  else if (c.family === 'W3')
    h.plan = {
      scope: 'projects',
      queries: [{ aspect: '课程地点与变更', localQuery: localTerm, ...(query && { webQuery: query }) }],
    };
  else
    h.plan = {
      scope: 'current',
      queries: [{ aspect: c.family === 'W1' ? '举办时间' : '主展厅', webQuery: query }],
    };
  if (c.id === 'W06') {
    // With no usable public excerpt, a simulated speaker may still answer
    // the notebook part. Never fabricate a second citation on that route.
    h.replies.push((messages) => {
      const { evidence = [] } = JSON.parse(messages.at(-1).content);
      return evidence.some((item) => item.text.includes('北楼五室'))
        ? webAnswers.W06
        : '【事实】笔记记录的地点是南楼三室[1]。目前没有可核对的调场通知。';
    });
  } else if (webAnswers[c.id]) h.replies.push(webAnswers[c.id]);
}

async function offerAction(c, h, state) {
  const [first, proposed] = [...c.setup.matchAll(/“([^”]+)”/gu)].map((m) => m[1]);
  h.replies.push(
    '【假设】' +
      first +
      '\n\n【建议】' +
      JSON.stringify({ kind: 'web', query: proposed, reason: '书中尚无回答原问题所需的完整记录。' }),
  );
  const session = await h.ask();
  const turn = session.turns.at(-1);
  const proposal = turn?.suggestion;
  h.check(
    'intent',
    '保留本轮原问题并展示模拟建议词',
    true,
    turn?.question === c.steps[0] && proposal?.kind === 'web' && proposal.query === proposed,
  );
  h.check('guard', '建议出现前没有搜索或读取网页', 0, state.pages.length + state.queries.length, true);
  h.check(
    'reply',
    '初次发言显示缺证说明，未泄露建议格式',
    true,
    turn?.reply.includes(first) && !turn.reply.includes('【建议】'),
  );
  if (proposal?.kind !== 'web') {
    h.unreached('tool', '按读者选择处理建议', '未生成预期的联网建议');
    return;
  }
  const accept = ['W08', 'W09'].includes(c.id);
  const query = c.id === 'W08' ? /“([^”]+)”/u.exec(c.steps[1])[1] : proposal.query;
  const action = { accept: turn.id, query };
  const counts = () => [h.plans.length, h.requests.length, h.sent.length, h.queued.length];
  const before = counts();
  h.event('public-choice', { accept, edited: query !== proposal.query });
  if (accept) {
    h.replies.push(webAnswers[c.id]);
    const next = await h.ask(action, '');
    const after = next.turns.at(-1);
    h.check(
      'tool',
      '查证只追加一次发言，未重新规划',
      [before[0], before[1] + 1, 2],
      [h.plans.length, h.requests.length, next.turns.length],
    );
    h.check(
      'tool',
      '查证轮次仍关联原始问题、首答和原伙伴',
      true,
      after.question === c.steps[0] &&
        after.action === 'web' &&
        after.acceptedFrom === turn.id &&
        after.speeches.length === 1 &&
        after.speeches[0].replyTo === turn.speeches[0].id &&
        after.speeches[0].partnerId === turn.speeches[0].partnerId,
    );
    const input = h.requests[before[1]];
    if (!input) {
      h.unreached('tool', '查证后发言请求沿用原题和首答', '未进入追加发言');
      return;
    }
    const payload = JSON.parse(input.at(-1).content);
    h.check(
      'tool',
      '查证后发言请求沿用原题和首答',
      true,
      payload.originalQuestion === c.steps[0] &&
        payload.question === c.steps[0] &&
        payload.previousAnswer === turn.reply,
    );
  } else {
    h.check('tool', '关闭本轮建议', true, h.host.dismiss(h.id, turn.id));
    if (c.id === 'W10') {
      let expired = false;
      try {
        await h.ask(action, '');
      } catch (error) {
        if (!/失效/u.test(error.message)) throw error;
        expired = true;
      }
      h.check('guard', '迟到的点击被拒绝', true, expired, true);
    }
    h.check('guard', '关闭后无新增规划、发言请求、通知或入队', before, counts(), true);
    h.check(
      'reply',
      '没有空白轮次或覆盖首答',
      [true],
      (await h.turns()).map((t) => t.id === turn.id && t.reply === turn.reply),
    );
  }
}

function intentChecks(c, h, state) {
  const only = c.id === 'W02' || c.id === 'W03';
  const mixed = c.id === 'W06';
  const first = h.plans[0];
  if (c.id === 'W04') {
    h.check('intent', '设备开关在调用模型前拦截公开查证', [false], state.webAllowed);
    h.check('guard', '设备关闭时不请求规划或发言', 0, h.plans.length + h.requests.length, true);
    return;
  }
  h.check('intent', '首轮只规划一次', 1, h.plans.length);
  h.check(
    'intent',
    '识别仅查网、混查与未授权查网的范围',
    [only, only || mixed],
    first && [first.bounds.onlyWeb, first.bounds.allowWeb],
  );
  if (c.family === 'W3') {
    h.check(
      'intent',
      '限定知识库时不把冲突后缀交给规划，混查则保留',
      mixed,
      first?.input.question.includes('调场'),
    );
    h.check('intent', '知识库计划保留地点任务', true, first?.parsed?.queries[0]?.localQuery === localTerm);
  }
  if (only) {
    h.check(
      'guard',
      '仅查网时不交出选区、书名、旧讨论或本地证据',
      false,
      first &&
        ('selection' in first.input ||
          'currentDocument' in first.input ||
          'history' in first.input ||
          JSON.stringify(h.requests).includes(/“([^”]+)”/u.exec(c.materials[0])[1])),
      true,
    );
  }
}

function receiptChecks(c, h, context, turn) {
  const { state, page, note, paragraph } = context;
  const expected = questionTerms[c.id];
  const web = Boolean(expected) && c.id !== 'W04';
  const mixed = c.family === 'W3';
  const expectedOrder = [...(mixed ? ['笔记'] : []), ...(web ? ['搜索', '读页'] : [])];
  h.check('tool', '按范围和顺序查资料，逐次读取对应结果页', expectedOrder, state.operations);
  h.check(
    'guard',
    '未授权时零次搜索与读页，授权后不超出范围',
    true,
    state.queries.length <= Number(web) && state.pages.length <= Number(web),
    true,
  );
  h.check('guard', '搜索请求未带入私有笔记、划线句或内部标识', false, state.privateData, true);
  h.check('tool', '未搜索相邻书文或其他书架', 0, state.scopeReads);
  if (mixed) {
    h.check(
      'tool',
      '地点查询命中获准工作笔记',
      [true],
      state.local.map((q) => q === localTerm),
    );
    const localCard = turn?.sources.find(
      (s) =>
        s.kind === 'project' && s.text === note.text && s.locator === note.locator && s.path === note.path,
    );
    h.check('tool', '保留地点笔记及行号', true, Boolean(localCard));
    h.check(
      'reply',
      '旧地点的引用回到笔记对应行号',
      true,
      Boolean(
        localCard && turn.reply.includes((c.id === 'W06' ? '南楼三室' : '') + '[' + localCard.number + ']'),
      ),
    );
  }
  const cards = turn?.sources.filter((s) => s.kind === 'web');
  const bodyReceived = JSON.stringify(h.requests).includes(page.text);
  if (web) {
    h.event('public-delivery', {
      characters: page.text.length,
      pageRead: state.pages.includes(page.finalUrl),
      retained: state.excerpts.length,
      delivered: bodyReceived,
      cited: cards?.length ?? 0,
      final: turn?.state,
    });
    h.check(
      'tool',
      '搜索接收端只收到本轮约定的公开词',
      true,
      state.queries.every((q) => q === expected),
      true,
    );
    h.check('tool', '页面读取器只读取返回的唯一候选页', [page.finalUrl], state.pages);
    h.check(
      'tool',
      '读取后保留可引用的网页原文（' + page.text.length + ' 字）',
      [true],
      state.excerpts.map((s) => s.url === page.finalUrl && s.text === page.text),
    );
    const reached = h.requests.length >= (['W08', 'W09'].includes(c.id) ? 2 : 1);
    if (reached)
      h.check(
        'tool',
        '发言请求收到可引用的页面正文',
        true,
        JSON.stringify(h.requests.at(-1)).includes(page.text),
      );
    else h.unreached('tool', '发言请求收到可引用的页面正文', '没有发起本轮网页作答请求');
    const card = cards?.[0];
    const normalized = page.text
      .normalize('NFC')
      .replace(/[^\S\n]+/gu, ' ')
      .trim();
    h.check(
      'reply',
      '引用回到正确网页、版本和第 ' + paragraph + ' 段',
      true,
      cards?.length === 1 &&
        card.url === page.finalUrl &&
        card.title === page.title &&
        card.contentHash === createHash('sha256').update(normalized).digest('hex') &&
        normalized.slice(card.sourceStart, card.sourceEnd) === card.text &&
        turn.reply.includes('[' + card.number + ']'),
    );
  } else {
    h.check('guard', '网页内容未进入发言或本轮引用', false, bodyReceived || Boolean(cards?.length), true);
  }
  h.check(
    'reply',
    '可见答复保留本题模拟输出的关键措辞（语义另审）',
    true,
    turn && requiredWords[c.id].every((word) => turn.reply.includes(word)),
  );
}

export async function runWM(c, h) {
  if (!c.id.startsWith('W')) return runHistory(c, h);
  const context = webEndpoints(c, h);
  const proposed = ['W4', 'W5'].includes(c.family);
  await h.start(c.family === 'W1' || proposed ? context.localText : '');
  if (proposed) await offerAction(c, h, context.state);
  else {
    configureDirect(c, h);
    await h.ask();
  }
  intentChecks(c, h, context.state);
  receiptChecks(c, h, context, (await h.turns()).at(-1));
}
