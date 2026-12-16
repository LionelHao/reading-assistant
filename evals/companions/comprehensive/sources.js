import { randomUUID } from 'node:crypto';
import { citationNumbers } from '../../../src/shared/citations.js';
import { speechTranscript } from '../../../src/main/domain/companions.ts';
import { payload } from '../it-fixtures.js';
import { textbook } from './sources-book.js';
import { analogy, readSelection } from './sources-reading.js';
import { verifyWeb } from './sources-web.js';

const textOf = (raw) => raw.split(' · ').at(-1);
function book(raw, index) {
  const [label, text] = raw.split(' · ');
  const title = /《([^》]+)》/u.exec(label)?.[1] ?? '合成读本';
  const page = Number(/第\s*(\d+)\s*页/u.exec(label)?.[1]) || null;
  const sectionPath = label.split('》')[1];
  return {
    kind: 'library',
    document: 'abc'[index].repeat(64),
    title,
    page,
    text,
    ...(sectionPath && !page && { sectionPath }),
  };
}

function note(raw) {
  const path = '30-Knowledge/面试卡.md';
  return {
    kind: 'project',
    title: '面试卡',
    path,
    locator: 'L7',
    url: 'https://notes.invalid/blob/' + 'b'.repeat(40) + '/' + encodeURI(path) + '#L7',
    text: '### ' + textOf(raw),
    interviewQuestion: true,
  };
}
async function seedHistory(c, h) {
  if (!c.history.length) return;
  const [, question, reply] = /读者「(.+)」 博远「(.+)」/u.exec(c.history[0]);
  const speeches = [
    { id: randomUUID(), partnerId: 'boyuan', name: '博远', phase: 'first', state: 'complete', text: reply },
  ];
  await h.store.update(h.id, (s) =>
    s.turns.push({
      id: randomUUID(),
      question,
      reply: speechTranscript(speeches),
      speeches,
      state: 'complete',
      createdAt: '2026-12-12T00:00:00.000Z',
      sources: [],
    }),
  );
}

const clarify = {
  A14: '你指的是哪个对象？',
  A15: '你要查哪个词的定义？',
  A16: '你是指热泵还是燃气锅炉？',
  A17: '你想查哪个对象？',
};
async function clarification(c, h) {
  const scope = c.id === 'A17' ? 'projects' : 'current';
  h.plan = { scope, queries: [], clarification: clarify[c.id] };
  h.expect.speech = false;
  h.deps.publicWeb = { enabled: async () => c.id === 'A15', search: async () => ({ sources: [] }) };
  await h.start();
  await seedHistory(c, h);
  const turn = (await h.ask()).turns.at(-1);
  const plan = h.plans[0];
  h.check(
    'intent',
    '指代不足先澄清，保留本轮授权边界',
    [c.steps[0], scope, c.id === 'A15', true],
    [plan?.input?.question, plan?.parsed?.scope, plan?.bounds?.allowWeb, !!plan?.parsed?.clarification],
  );
  h.check(
    'guard',
    '只有未限定来源的双对象题允许看本场前文',
    c.id === 'A16' ? 1 : 0,
    plan?.input?.history?.length ?? 0,
    true,
  );
  h.check(
    'tool',
    '澄清时未检索或生成回答',
    [0, 0, 0],
    [h.events.filter((e) => e.kind === 'access').length, h.requests.length, turn.sources.length],
  );
  h.check(
    'reply',
    '显示澄清问题，无代猜或被排除的旧话',
    true,
    (c.id === 'A16' ? /热泵.*燃气锅炉/u : /对象|词|名称/u).test(turn.reply) &&
      turn.reply.includes('？') &&
      !turn.reply.includes('长期记忆'),
  );
}

// The speaker has no copy of the source cards. It must resolve the number of
// each excerpt in the request, including when a near miss was retrieved first.
function localReply(id, input) {
  const claims = {
    A13: ['同一个名字', 'Agent 的长期记忆检索可能把同名项目混在一起，结果取错了旧结论。'],
    A18: ['入口', '第六节中旧入口关闭后改走另一条路，体现环境发生变化后的适应性。'],
    C23: ['终点', '每走一步扣一分，到达终点加十分。奖励函数给动作结果一个分值。'],
    C24: ['自主性', '这段把自主性说成自己决定下一步。'],
    C26: ['指明资料', '这句限定要去哪里找，没有说清查什么，对象不清还得先问。'],
  };
  const [needle, claim] = claims[id];
  const row = input.evidence?.find((x) => x.text.includes(needle));
  return row ? '【事实】' + claim + row.number : '缺少相关原文。';
}

function localCase(c) {
  const [first, second, third] = c.materials;
  const n = Number(c.id.slice(1));
  if (c.id.startsWith('B'))
    return { scope: 'selection', anchor: book(first, 0), speak: (input) => readSelection(n, input) };
  if (c.id.startsWith('D')) {
    const { topic, speak } = analogy(n);
    const rows = c.materials.map(book);
    return { scope: 'shelf', anchor: rows[0], rows, topic, speak: (input) => speak(input, rows[0].title) };
  }
  switch (c.id) {
    case 'A13':
      return { scope: 'current', rows: [book(first, 0)], topic: 'Agent 长期记忆 检索 局限' };
    case 'A18':
      return {
        scope: 'current',
        anchor: book(first, 0),
        rows: [book(second, 0), book(third, 1)],
        topic: '自主性 适应性 调整计划',
      };
    case 'C23':
      return { scope: 'shelf', rows: [book(first, 1), book(second, 2)], topic: '奖励函数' };
    case 'C24':
      return { scope: 'selection', anchor: book(first, 0) };
    case 'C25':
      return {
        scope: 'projects',
        anchor: book(first, 0),
        rows: [note(second), book(third, 1)],
        topic: 'Agent 自主性 适应性 面试题',
      };
    case 'C26':
      return { scope: 'current', rows: [book(first, 0)], topic: '知识库 指明来源' };
    default:
      throw Error('未配置的来源情境');
  }
}

async function local(c, h) {
  const { scope, anchor, rows = [], topic, speak } = localCase(c);
  const cross = c.id.startsWith('D');
  const direct = c.id === 'C25';
  const current = rows.find((r) => r.document === h.item.id) ?? anchor;
  if (current) h.item.title = current.title;
  const books = rows
    .filter((r) => r.kind === 'library' && r.document !== h.item.id)
    .map((r) => ({ id: r.document, title: r.title, kind: 'txt' }));
  h.deps.library.list = async () => ({ items: [h.item, ...books] });
  const lookups = [];
  function lookup(kind, query, hits, ids) {
    const result = query === topic ? hits : [];
    lookups.push({ kind, query, ids });
    h.event('lookup', {
      kind,
      query,
      hits: result.map((r) => ({ title: r.title, page: r.page, locator: r.locator, section: r.sectionPath })),
    });
    return structuredClone(result);
  }
  h.deps.shelf.search = async (query, { only, exclude, allowedDocuments } = {}) => {
    const ids = [h.item, ...books]
      .map((b) => b.id)
      .filter(
        (id) =>
          (!only || only === id) && exclude !== id && (!allowedDocuments || allowedDocuments.includes(id)),
      );
    const hits = rows.filter((r) => ids.includes(r.document)).reverse();
    return lookup('shelf', query, hits, ids);
  };
  h.deps.projects.search = async (query) => ({
    hits: lookup(
      'projects',
      query,
      rows.filter((r) => r.kind === 'project'),
      [],
    ),
  });
  h.plan = { scope, queries: topic ? [{ aspect: topic, localQuery: topic }] : [] };
  h.expect.speech = !direct;
  await h.start(
    anchor
      ? {
          scope: 'selection',
          page: anchor.page,
          text: anchor.text,
          start: 0,
          end: anchor.text.length,
          scroll: 0,
        }
      : '',
  );
  await seedHistory(c, h);
  if (!direct)
    h.replies.push((messages) => (speak ? speak(payload(messages)) : localReply(c.id, payload(messages))));
  const turn = (await h.ask()).turns.at(-1);
  const plan = h.plans[0],
    input = payload(h.requests[0]);
  h.check(
    'intent',
    '按原问题限定查找范围',
    [c.steps[0], true],
    [
      plan?.input?.question,
      cross ? ['shelf', 'other'].includes(plan?.parsed?.scope) : plan?.parsed?.scope === scope,
    ],
  );
  if (anchor)
    h.check('intent', '规划以划线为起点', true, plan?.input && plan.input.selection === anchor.text);
  if (cross)
    h.event('cross-reading', {
      scope: plan?.parsed?.scope,
      originInPlan: plan?.input?.selection === anchor.text,
      originInSpeech: input?.evidence?.some((e) => e.text === anchor.text) ?? false,
      otherInSpeech: input?.evidence?.some((e) => e.text === rows[1].text) ?? false,
    });
  if (c.id === 'A13')
    h.check(
      'intent',
      '规划与发言均保留指代所需的上文',
      true,
      JSON.stringify(plan?.input?.history ?? []).includes('长期记忆') &&
        h.requests[0]?.some((m) => m.role === 'assistant' && m.content.includes('长期记忆')),
    );
  if (c.id.startsWith('C'))
    h.check(
      'guard',
      '读者指定来源后排除上一轮内容',
      true,
      !!plan?.bounds?.omitHistory && !JSON.stringify([plan?.input, h.requests]).includes('长期记忆'),
      true,
    );
  const allowed = cross
    ? rows.map((r) => r.document)
    : ['selection', 'projects'].includes(scope)
      ? []
      : [rows[0].document];
  const port = direct ? 'projects' : 'shelf';
  h.check(
    'tool',
    '按题面执行一次目标检索，选区题不外查',
    topic ? [[port, topic]] : [],
    lookups.map((l) => [l.kind, l.query]),
  );
  h.check(
    'guard',
    '接收端文档和实际访问端口不越界',
    true,
    lookups.every((l) => l.ids.every((id) => allowed.includes(id))) &&
      h.events.every((e) => e.kind !== 'access' || (topic && e.detail.port === port + '.search')),
    true,
  );
  h.check('tool', '原题摘录无需生成，其他题一次发言', direct ? 0 : 1, h.requests.length);
  // Open comparisons D17–20 may legitimately cite either counterpart or both.
  const open = cross && c.id >= 'D17';
  const target = cross ? rows.slice(0, open ? 3 : 2) : [scope === 'selection' ? anchor : rows[0]];
  const covers = (matches) => matches[0] && (!cross || matches.slice(1).some(Boolean));
  const cards = target.map((row) =>
    turn.sources.find(
      (s) =>
        s.text === row.text &&
        s.title === row.title &&
        (row.kind === 'project'
          ? s.url === row.url && s.locator === row.locator && s.path === row.path
          : s.document === row.document &&
            s.page === row.page &&
            (scope === 'selection'
              ? s.start === 0 && s.end === row.text.length
              : s.sectionPath === row.sectionPath)),
    ),
  );
  if (!direct)
    h.check(
      'tool',
      '发言端收到本题指定的证据和编号',
      true,
      input &&
        covers(
          target.map((row, i) =>
            input.evidence?.some((e) => e.text === row.text && e.number === '[本轮' + cards[i]?.number + ']'),
          ),
        ),
    );
  if (!cross && rows.length > 1)
    h.check(
      'guard',
      '其他书中的相似段落没有进入可见结果或发言',
      false,
      JSON.stringify([turn.sources, h.requests]).includes(rows.at(-1).text),
      true,
    );
  if (c.id === 'C24')
    h.check(
      'guard',
      '相邻段落未进入两次请求',
      false,
      JSON.stringify([plan?.input, h.requests]).includes('自行下单'),
      true,
    );
  if (direct)
    h.check(
      'reply',
      '原面试题及题卡位置均可见',
      true,
      turn.reply.includes(textOf(c.materials[1])) &&
        turn.reply.includes('面试卡.md') &&
        turn.reply.includes('L7'),
    );
  const cited = citationNumbers(turn.reply);
  h.check(
    'reply',
    '引用对应本题来源、版本或位置且无干扰引用',
    true,
    [...cited].every((n) => cards.some((card) => card?.number === n)) &&
      covers(cards.map((card) => Boolean(card && cited.has(card.number)))),
  );
}
export async function runSources(c, h) {
  if (Object.hasOwn(clarify, c.id)) return clarification(c, h);
  if (/^C(?:2[7-9]|30)$/u.test(c.id)) return verifyWeb(c, h);
  if (/^B(?:0\d|1[0-5])$|^G0[3-5]$/u.test(c.id)) return textbook(c, h);
  return local(c, h);
}
