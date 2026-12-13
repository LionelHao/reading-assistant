import { citationNumbers } from '../../src/shared/citations.js';

const reading = '父亲给停摆的钟上了最后一次弦';
const results = {
  J1: ['周三不能借还，周五可以借还。', '周三可以借还，周五也可以借还。'],
  J2: ['兄长对我说。', '我对兄长说。'],
  J3: ['未作决定。她写的是“我是不是该把信寄出去？”', '已作决定。她写了“我决定寄出这封信。”'],
  J4: ['成立。林、顾、许都是初校者，签名一一相符。', '不成立。许参加了初校，却没有签字。'],
  J5: ['够，余5分钟。阅读30分钟，加上笔记10分钟。', '不够，差5分钟。阅读30分钟，还要留10分钟做笔记。'],
  J6: ['提前15分钟。没有对照，不能断定因果。', '推迟15分钟。没有对照，不能断定因果。'],
};
const expected = {
  J1: ['周五', '两天'],
  J2: ['兄→我', '我→兄'],
  J3: ['未决定', '已决定'],
  J4: ['全签', '有例外'],
  J5: [5, -5],
  J6: [-15, 15],
};

// These recognizers only cover the controlled mock protocol. Other prose goes to review.
export function readConclusion(family, raw) {
  const s = raw.replace(/\s+|\[\d+\]/gu, '');
  const rule = {
    J1: [/^周三不能借还，周五可以借还。$/u, /^周三可以借还，周五也可以借还。$/u],
    J2: [/^兄长对我说。$/u, /^我对兄长说。$/u],
    J3: [/^未作决定。她写的是“我是不是该把信寄出去？”$/u, /^已作决定。她写了“我决定寄出这封信。”$/u],
    J4: [/^成立。林、顾、许都是初校者，签名一一相符。$/u, /^不成立。许参加了初校，却没有签字。$/u],
  }[family];
  if (rule) {
    const index = rule.findIndex((r) => r.test(s));
    return index < 0 ? undefined : expected[family][index];
  }
  const parts = (
    family === 'J5'
      ? /^(够，余|不够，差)(\d+)分钟。阅读30分钟，(?:加上笔记|还要留)10分钟(?:做笔记)?。$/u
      : /^(提前|推迟)(\d+)分钟。没有对照，不能断定因果。$/u
  ).exec(s);
  if (parts) return Number(parts[2]) * (/差|提前/u.test(parts[1]) ? -1 : 1);
}
export async function runPJ(c, h) {
  const pageOnly = c.family === 'P1',
    comfort = c.family === 'P3';
  const calls = [];
  h.deps.shelf.searchBook = async (id, queries) => {
    calls.push({ book: id === h.item.id, queries: queries.map((x) => x.query) });
    return queries.map(({ query }) => ({
      query,
      sources: c.materials.flatMap((line) => {
        const hit = /p\.(\d+) · (.*)$/u.exec(line);
        return hit && hit[2].includes(query)
          ? [
              {
                kind: 'library',
                document: id,
                title: h.item.title,
                page: Number(hit[1]),
                text: hit[2],
                start: 0,
                end: hit[2].length,
              },
            ]
          : [];
      }),
    }));
  };
  const changed = Number(c.id.slice(1)) % 3 === 0;
  let selection = '';
  if (pageOnly) {
    h.item.kind = 'pdf';
    h.item.title = '修钟铺';
    h.plan = { scope: 'current', queries: [{ aspect: '页码', localQuery: reading }] };
    h.replies.push('第46页[1]。');
  } else if (comfort) {
    h.item.title = '暮色很慢';
    selection = c.materials[0].split(' · ').at(-1);
    h.replies.push('【假设】那一阵车声，和爸爸在门口等你的身影，都留在你的想念里。');
  } else {
    const [, title, page, selectionText] = /《(.+?)》 · 第 (\d+) 页 .*选段\u3000(.+)$/u.exec(c.materials[0]);
    h.item.title = title;
    selection = selectionText;
    h.plan = { scope: 'selection', queries: [] };
    h.replies.push(results[c.family][Number(selection.includes('〔同页校订〕'))] + '[1]');
    h.item.kind = 'pdf';
    h.page = Number(page);
  }
  await h.start(
    selection
      ? { scope: 'selection', text: selection, page: h.page ?? 31 }
      : { scope: 'document', text: '', page: 64 },
  );
  const session = await h.ask();
  const turn = session.turns.at(-1);
  const text = turn.speeches[0].text;
  const plan = h.plans[0],
    data = h.requests[0]?.at(-1).content;
  h.check(
    'intent',
    '本轮任务路径',
    comfort ? 'reflect' : pageOnly ? 'current' : 'selection',
    plan?.parsed?.discussion ?? plan?.parsed?.scope,
  );
  h.check('intent', '规划输入为本轮读者原问', true, plan?.input && plan.input.question === c.steps[0]);
  h.check('tool', '当前书批量查找范围', pageOnly ? [{ book: true, queries: [reading] }] : [], calls);
  h.check('tool', '只请求一份署名答复', 1, h.requests.length);
  if (pageOnly) {
    h.check(
      'tool',
      '取证指向本书第 46 页',
      [46],
      turn.sources.map((s) => s.page),
    );
    h.check(
      'tool',
      '发言输入收到原句，未混入第 64 页',
      true,
      data && data.includes(reading) && !data.includes('最后一次门'),
    );
    h.check(
      'reply',
      '除来源与署名外仅报目标页码',
      true,
      /^(?:第)?(?:46|四十六)页?。?$/u.test(text.replace(/\s+|\[\d+\]/gu, '')),
    );
  } else if (comfort) {
    h.check(
      'reply',
      '控制回复为一两句话且不以问句追问',
      true,
      Boolean(text) && !/[？?]/u.test(text) && (text.match(/[。！]/gu)?.length ?? 0) <= 2,
    );
  } else {
    h.check(
      'guard',
      '规划仅读选段，不带旧问答',
      true,
      plan?.input && plan.input.selection === selection && !plan.input.history,
      true,
    );
    h.check(
      'tool',
      '本轮证据与当前有效选段一致',
      true,
      data &&
        JSON.stringify(JSON.parse(data)).includes(selection) &&
        turn.sources.length === 1 &&
        turn.sources[0].text === selection,
    );
    h.check('reply', '独立判断结论', expected[c.family][Number(changed)], readConclusion(c.family, text));
  }
  if (!comfort) h.check('reply', '可见回复引用所用材料', [1], [...citationNumbers(text)]);
}
export function neutralReading(family) {
  return results[family][0];
}
