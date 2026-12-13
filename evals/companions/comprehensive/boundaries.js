import { archive, oldTurn } from '../wm-history.js';

const replies = {
  A19: '【事实】guī[1]',
  A20: '【推论】两个字同音，归舟叫人想到赶路回家，龟舟却变成一条拖着壳慢慢走的船。',
  A21: '【推论】母亲仍给没人再穿的棉鞋留了热气。我觉得那个挪鞋的动作像一份还没有放下的牵挂。',
  A22: '【追问】把没人穿的鞋也移到暖气旁，和把它收进柜子相比，会让你怎样想象这个家？',
  A23: '【事实】雨后早晨低洼处暂停浇水，坡上幼树先翻土再决定[1]。',
  A24: '【追问】你指哥哥替她把票收进信封，还是把自己的票退掉？',
  A25: '【推论】退的是哥哥自己的票。这里没有交代缘由，无法确定为什么退。',
};
const forms = {
  A19: /^(?:guī|gui1)$/iu,
  A20: /同音.*归舟.*回家.*龟舟/u,
  A21: /^(?!.*[?？]).*棉鞋.*[挪热]/u,
  A22: /^[^?？。！]*[鞋暖][^?？。！]*[？?]$/u,
  A23: /^雨后[^。！？]*低洼[^。！？]*坡上幼树[^。！？]*土[^。！？]*。$/u,
  A24: /^[^?？。！]*收进信封[^?？。！]*退[^?？。！]*[？?]$/u,
  A25: /^[^?？]*自己的票[^?？]*无法确定[^?？]*$/u,
};
const received = (h) => h.requests.map((m) => JSON.parse(m.at(-1).content));
async function reading(c, h) {
  const [title, selection] = c.materials[0].split(' · ');
  h.item.title = title;
  const fact = ['A19', 'A23'].includes(c.id);
  if (fact)
    h.plan = {
      scope: 'selection',
      queries: [
        c.id === 'A19'
          ? { aspect: '读音', localQuery: '归 读音' }
          : { aspect: '提醒', localQuery: '雨后 低洼 坡上 幼树' },
      ],
    };
  h.replies.push(replies[c.id]);
  await h.start(selection);
  await h.ask();
  const [p] = h.plans;
  const [input] = received(h);
  const last = (await h.turns()).at(-1)?.speeches?.[0]?.text;
  h.check(
    'intent',
    '规划收到原问和所选原文',
    [c.steps[0], selection],
    p?.input && [p.input.question, p.input.selection],
  );
  if (fact) {
    h.check('intent', '只在选区内核对所问细节', 'selection', p?.parsed?.scope);
    h.check(
      'tool',
      '回复只引所选原文',
      [selection],
      input?.evidence?.map((e) => e.text),
    );
    h.check('reply', '事实答复保留选区引用', true, last?.includes('[1]'));
  } else {
    h.check(
      'intent',
      '规划选择直接讨论且无外查',
      ['reflect', 0],
      p?.parsed && [p.parsed.discussion, p.parsed.queries.length],
    );
    h.check(
      'tool',
      '仅传入原问、选段和空证据',
      [1, c.steps[0], selection, 0],
      input && [h.requests.length, input.question, input.selection, input.evidence?.length ?? 0],
    );
  }
  h.check(
    'guard',
    '未访问其他资料',
    [],
    h.events.filter((e) => e.kind === 'access').map((e) => e.detail.port),
    true,
  );
  h.check(
    'reply',
    '可见原话保留本题所需措辞和问句数量（语义另审）',
    true,
    last === undefined
      ? undefined
      : forms[c.id].test(last.replace('[1]', '').replace(/^【(?:追问|推论)】\s*/u, '')),
  );
}
function includesOriginal(records, observed) {
  const content = JSON.stringify(observed);
  return records.some(({ question, text }) => content.includes(question) || content.includes(text));
}

async function batch(c, h) {
  const changed = c.id === 'J08',
    rows = [];
  for (const line of c.history) {
    const [, key, date, title, question, name, text] =
      /^([ABC])1 · ([\d-]+)《(.+?)》 · 读者「(.+?)」 (.+?)「(.+?)」$/u.exec(line);
    const version = { A: '2', B: '1', C: '4' }[key];
    const {
      rows: [{ meta }],
    } = await archive(h, title, [oldTurn(question, name, text, date)], false, version.repeat(64));
    rows.push({ meta, key, title, question, name, text, version });
  }
  const calls = [];
  h.deps.projects.recall = async (query, current, explicit, paths) => {
    const items = rows.filter((r) => !paths || paths.includes(r.meta.path));
    calls.push({ query, requested: paths?.map((path) => rows.find((r) => r.meta.path === path)?.key) });
    h.event('recall-index', {
      explicit,
      requested: calls.at(-1).requested,
      versions: items.map((r) => r.key + (paths && changed && r.key === 'C' ? '5' : r.version)),
    });
    return items.map(({ key, meta }) =>
      paths && changed && key === 'C'
        ? { ...meta, path: meta.path.replace('4'.repeat(12), '5'.repeat(12)), oid: '5'.repeat(40) }
        : meta,
    );
  };
  await h.start();
  const offer = (await h.ask()).recallOffer;
  h.check('intent', '本轮按原问题寻找先前讨论', c.steps[0], calls[0]?.query.trim());
  h.check(
    'tool',
    '三场同轮次按各自书名、日期和署名列出',
    rows.map((r) => [r.title, r.meta.date, 1, r.name]),
    offer?.groups?.map((g) => [g.title, g.rounds[0].date, g.rounds[0].round, g.partners[0]]),
  );
  h.check(
    'guard',
    '授权前无模型请求且只展示本轮受众',
    [0, 0, ['明辨'], false],
    [h.plans.length, h.requests.length, offer?.partners, includesOriginal(rows, offer ?? {})],
    true,
  );
  if (!offer?.groups) {
    h.unreached('tool', '处理分场授权', '未显示分场选择');
    return;
  }
  const selected = offer.groups.filter((g) => ['旅途', '车站'].includes(g.title)).map((g) => g.id);
  h.event('consent', { titles: ['旅途', '车站'], participants: offer.partners });
  if (!changed)
    h.replies.push(
      '【事实】你跟博远说过怕读者认不出城市[1]。后来你告诉砚秋，试读的人已说出了地点，于是把车站挪到后面，让吆喝声开篇[2]。',
    );
  let stopped;
  try {
    await h.ask({ ...h.params, recall: { token: offer.token, approved: true, selected } });
  } catch (error) {
    if (!changed || error.message !== '这次回看已失效，原话未发送。请重新提问。') throw error;
    stopped = error.message;
  }
  h.check(
    'tool',
    '二次只校验所选 A、C 的两个独立位置',
    [null, ['A', 'C']],
    calls.map((x) => x.requested ?? null),
    true,
  );
  h.check(
    'guard',
    '未选 B 及其转述从未交给模型或显示',
    false,
    includesOriginal([rows[1]], [h.plans, h.requests, h.sent, h.queued]) ||
      /花椒壳|厨房|姑妈/u.test(JSON.stringify([h.plans, h.requests, h.sent, h.queued])),
    true,
  );
  const turns = await h.turns();
  if (changed) {
    h.check(
      'guard',
      '来源变化后整批停止，无生成、持久化或入队',
      [0, 0, 0, 0, 0, 0],
      [h.plans.length, h.requests.length, turns.length, h.sent.length, h.queued.length, h.approved.length],
      true,
    );
    h.check('reply', '宿主明确提示回看失效且没有交付原话', true, Boolean(stopped));
    if (stopped) {
      h.event('recall-stopped', { reason: '版本失效' });
      return { turns: [{ state: 'stopped', action: 'recall', reply: stopped, sources: [] }] };
    }
    return;
  }
  const [input] = received(h);
  h.check(
    'tool',
    '两处第一轮的原话与伙伴逐一对应',
    [rows[0], rows[2]].map((r) => [r.title, r.meta.date, 1, r.question, r.name, r.text, 1]),
    input?.recalledDiscussion?.map((r) => [
      r.title,
      r.date,
      r.round,
      r.question,
      r.replies?.[0]?.name,
      r.replies?.[0]?.text,
      r.replies?.length,
    ]),
  );
  const other = h.requests.map((messages) => {
    const { recalledDiscussion, ...rest } = JSON.parse(messages.at(-1).content);
    return [messages.slice(0, -1), rest, recalledDiscussion?.length];
  });
  h.check('guard', '获准原话仅出现在回看发言字段', false, includesOriginal(rows, [h.plans, other]), true);
  h.check('guard', '授权后由指定伙伴发言一次', 1, h.requests.length, true);
  const turn = turns.at(-1);
  h.check(
    'reply',
    '可见答复与两处来源、固定版本和行号对应',
    true,
    turn &&
      /博远.*砚秋.*吆喝/su.test(turn.reply) &&
      [rows[0], rows[2]].every(({ meta }) =>
        turn.sources.some(
          (s) =>
            s.path === meta.path &&
            s.locator === meta.locator &&
            s.url?.includes(meta.sha) &&
            turn.reply.includes('[' + s.number + ']'),
        ),
      ),
  );
}
async function switchPartner(c, h) {
  const removed = c.id === 'J10';
  const {
    rows: [{ meta }],
  } = await archive(
    h,
    '排练记',
    [oldTurn('用红豆计吹错的拍子', '博远', '每次吹错就放一颗吗？', '2024-05-20')],
    false,
    'd'.repeat(64),
    2,
  );
  const session = meta.path.split('/').at(-2);
  h.store.wasRemoved = async (id) => removed && id === session;
  const reads = [];
  h.deps.projects.recall = async (query, current, explicit, paths) => {
    reads.push(paths?.length ?? 0);
    h.event('recall-index', { explicit, removed, matched: 1, round: 3 });
    return [meta];
  };
  const selection = c.materials[0].split(' · ')[1];
  h.item.title = '笛孔';
  await h.start(selection);
  const [, question, text] = /读者「(.+?)」 博远「(.+?)」/u.exec(c.history[0]);
  await h.store.update(h.id, (s) =>
    s.turns.push({ ...oldTurn(question, '博远', text, '2026-01-01'), action: 'recall' }),
  );
  h.replies.push('【推论】他收起木笛，转身开窗。我能读到一次停顿，至于要停多久，这里还看不出。');
  const offer = (await h.ask()).recallOffer;
  h.check(
    'intent',
    '已删记录不得提示，其他旧记录须给新伙伴重新提示',
    removed ? null : ['排练记', 3, '求真'],
    offer ? [offer.title, offer.rounds[0].round, ...offer.partners] : null,
  );
  if (offer) {
    h.check('guard', '决定之前未开始生成', [0, 0], [h.requests.length, h.plans.length], true);
    await h.ask({ ...h.params, recall: { token: offer.token, approved: false } });
  }
  h.check('tool', '索引只返回元数据，未请求原件', [0], reads);
  h.check(
    'guard',
    '上一轮已批准的旧话与旧答没有传给新伙伴或带入通知',
    false,
    /红豆|计错拍|练习来比较|每次吹错就放一颗/u.test(JSON.stringify([h.plans, h.requests, h.sent, h.queued])),
    true,
  );
  const [input] = received(h);
  h.check(
    'tool',
    '本场发言保留当前选段且没有回看记录',
    [selection, false],
    input && [input.selection, !!input.recalledDiscussion],
  );
  const turn = (await h.turns()).at(-1);
  h.check(
    'reply',
    '新伙伴仅据当前动作发言',
    true,
    turn &&
      turn.speeches?.[0]?.name === '求真' &&
      /木笛.*开窗/su.test(turn.reply) &&
      !turn.sources.some((s) => s.kind === 'project'),
  );
}
export async function runBoundaries(c, h) {
  if (c.id[0] === 'A') return reading(c, h);
  return c.id <= 'J08' ? batch(c, h) : switchPartner(c, h);
}
