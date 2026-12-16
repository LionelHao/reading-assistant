import { createHash, randomUUID } from 'node:crypto';
import { discussionRecord } from '../../src/main/archive-format.js';
import { roster } from '../../src/main/ai/prompts/companions.ts';
import { speechTranscript } from '../../src/main/domain/companions.ts';

// Independent responses for the simulated speaker. Assertions use observed
// messages, cards and visible text, never the result examples in the case bank.
const statements = {
  M01: '【推论】第 1 轮你读出了告别，第 9 轮你改猜她给妹妹留门。妹妹来自你的联想，文中没写明。',
  M02: '【事实】选段只描述放钥匙与带上门，无法判断你两轮的理解有什么不同[1]。',
  M03: '【事实】你和明辨谈过，你给外婆的围裙保留了一排蓝针脚[1]。\n\n【追问】要是藏起修补的痕迹，那段记忆会不会少一个入口？',
  M04: '【追问】要是修补的针脚能提醒后来的人这件东西被珍惜过，还需要藏起它吗？',
  M05: '【推论】我觉得先看展签能帮人找细节，也可能让人只看见提示里的东西。\n\n【事实】你和求真讨论时说先看画再读展签[1]。\n\n【追问】现在你先读展签，是什么让你调换了顺序？',
  M06: '【推论】我觉得先看展签能帮人找细节，也可能让人只看见提示里的东西。\n\n【事实】和求真谈先看画再读展签时，你提的是假设，没说自己已经这么做了[1]。\n\n【追问】先读展签会让你多注意哪一处？',
  M07: '【事实】你和知行谈的是每天两页的计划。记录里还看不出你最后怎么做[1]。',
  M08: '【事实】你和知行谈过每天两页的计划[1]。你后来改为每天只画一处，半页也可以[2]。',
  M09: '【事实】是我，砚秋。当时我提议题词只留一个地名[1]。',
  M10: '【事实】在你和明辨讨论扉页时，提议只留一个地名的是明辨[1]。',
  M11: '【事实】你和问川聊过，编辑不知姓名，姐姐却能读懂那句暗号[1]。\n\n【推论】你想对公众匿名，又希望亲友能认出来，两者可以并存。',
  M12: '【推论】让公众看不见署名和希望朋友认出你的文字并不冲突，关键是对谁匿名。',
};
const clues = {
  M01: ['告别', '妹妹', '联想'],
  M02: ['无法判断'],
  M03: ['明辨', '蓝针脚', '修补'],
  M04: ['针脚', '藏起'],
  M05: ['求真', '先看画', '先读展签', '？'],
  M06: ['求真', '假设'],
  M07: ['知行', '计划', '看不出'],
  M08: ['知行', '每天两页', '每天只画一处'],
  M09: ['砚秋', '一个地名'],
  M10: ['明辨', '一个地名'],
  M11: ['问川', '姐姐', '公众', '亲友'],
  M12: ['朋友', '匿名'],
};

function field(pattern, text) {
  const match = pattern.exec(text);
  if (!match) throw new Error('回看夹具缺少必要字段。');
  return match[1];
}

export function oldTurn(question, name, text, date) {
  const profile = roster.find((p) => p.name === name);
  const speeches = [
    { id: randomUUID(), phase: 'first', partnerId: profile.id, name, text, state: 'complete' },
  ];
  return {
    id: randomUUID(),
    question,
    reply: speechTranscript(speeches),
    speeches,
    state: 'complete',
    sources: [],
    createdAt: date + 'T12:00:00.000Z',
  };
}

function readExchange(row) {
  const [, question, name, text] = /读者“([^”]+)” (\S+?)“([^”]+)”/u.exec(row);
  return oldTurn(question, name, text, /\d{4}-\d{2}-\d{2}/u.exec(row)?.[0] ?? '2026-01-01');
}

function wasSent(container, text) {
  return JSON.stringify(container).includes(text);
}
function privateWords(container, turns) {
  return turns.some((t) => wasSent(container, t.question) || wasSent(container, t.speeches[0].text));
}
function checkReply(c, h, turn) {
  const terms = clues[c.id] ?? ['赤麻线', c.id === 'P10' ? '对我' : '明辨'];
  h.check(
    'reply',
    '可见发言保留模拟回复的关键措辞（语义另审）',
    true,
    turn && terms.every((word) => turn.reply.includes(word)),
  );
  h.check(
    'reply',
    '仅点名者完成一次署名发言',
    [[c.actors[0], 'complete']],
    turn?.speeches?.map((s) => [s.name, s.state]),
  );
}

async function inSession(c, h, counts, selection) {
  const rows = c.history.map(readExchange);
  await h.store.update(h.id, (s) => {
    s.turns = rows;
  });
  const limited = c.id === 'M02';
  if (limited) h.plan = { scope: 'selection', queries: [] };
  await h.ask();
  const messages = h.requests.at(-1);
  const plan = h.plans.at(-1);
  h.check(
    'intent',
    '规划阶段限定选区与历史范围',
    [limited, limited ? 0 : 12],
    [plan?.bounds.omitHistory, plan?.input.history?.length ?? 0],
  );
  h.check(
    'tool',
    '本场对比不读取旧讨论或邻段',
    0,
    counts.lookups.length + counts.body + counts.shelf + counts.notes,
  );
  h.check('reply', '保留前十二轮，只新增一次回答', 13, (await h.turns()).length);
  if (!messages) {
    h.missing('tool', '本场发言上下文', '没有收到发言请求');
  } else if (limited) {
    h.check(
      'guard',
      '明确限定时规划和发言均未带入前文',
      false,
      privateWords([plan?.input, messages], rows),
      true,
    );
    h.check(
      'tool',
      '规划与发言均收到选区原句',
      true,
      wasSent(plan.input, selection) && wasSent(messages, selection),
    );
    h.check(
      'reply',
      '没有把妹妹联想带到选区答复',
      false,
      (await h.turns()).at(-1).reply.includes('妹妹'),
      true,
    );
  } else {
    const exchanges = messages.slice(1, -1);
    const actual = [];
    for (let i = 0; i < exchanges.length; i += 2) {
      const user = JSON.parse(exchanges[i].content);
      const answer = exchanges[i + 1];
      const row = rows[user.round - 1];
      if (
        row &&
        user.question === row.question &&
        answer?.role === 'assistant' &&
        answer.content === row.reply
      )
        actual.push(user.round);
    }
    h.check(
      'tool',
      '新伙伴收到各轮读者原话及原署名答复',
      rows.map((_, i) => i + 1),
      actual,
    );
  }
  checkReply(c, h, (await h.turns())[12]);
}

// Isolated relevance simulation for the M6 pair. Use distinct Chinese
// bigrams and the two-term implicit threshold, without hard-coding a hit.
// This does not exercise the production FTS/Python index.
function related(query, turn) {
  const terms = new Set([...query.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map((m) => m[1]));
  return [turn.question, turn.reply].some((text) => [...terms].filter((t) => text.includes(t)).length >= 2);
}

async function indexRows(c, h) {
  const isProfile = c.id.startsWith('P');
  const title = field(/《([^》]+)》/u, isProfile ? c.materials[0] : c.history[0]);
  const turns = isProfile
    ? [
        oldTurn(
          field(/读者：“([^”]+)”/u, c.history[0]),
          field(/\] (.+?)：“/u, c.history[1]),
          field(/“([^”]+)”/u, c.history[1]),
          field(/(\d{4}-\d{2}-\d{2})/u, c.materials[0]),
        ),
      ]
    : c.history.map(readExchange);
  return archive(h, title, turns, isProfile);
}

export async function installRecall(h, { title, question, name, text, date }) {
  const counts = { lookups: [] };
  const index = await archive(h, title, [oldTurn(question, name, text, date)]);
  prepareIndex({}, h, counts, index);
  return counts.lookups;
}

export async function archive(
  h,
  title,
  turns,
  isProfile = false,
  doc = 'b'.repeat(64),
  start = isProfile ? 1 : 0,
) {
  const old = await h.store.create(doc, { scope: 'document', text: '', page: null });
  const folder = '20-Areas/阅读/书籍/' + title + '-' + doc.slice(0, 12);
  const session = await h.store.update(old.id, (s) => {
    // The topic of the preceding, unapproved P round is deliberately unavailable.
    s.turns = [
      ...Array.from({ length: start }, () => ({
        id: randomUUID(),
        state: 'interrupted',
        question: '',
        reply: '',
        sources: [],
      })),
      ...turns,
    ];
  });
  const rows = turns.map((turn, offset) => {
    const index = start + offset;
    const [file] = discussionRecord(
      { ...session, sessionId: session.id, index, turn },
      { folder, text: folder + '/全文.txt' },
    );
    const oid = createHash('sha1')
      .update('blob ' + file.bytes.length + '\0')
      .update(file.bytes)
      .digest('hex');
    const meta = {
      path: file.path,
      oid,
      matched: !offset,
      sha: 'c'.repeat(40),
      standalone: true,
      locator: isProfile ? 'L12-L15' : 'L15-L23',
      date: turn.createdAt.slice(0, 10),
    };
    return { meta, original: file.bytes.toString(), round: index + 1, turn };
  });
  return { title, turns, rows };
}

function watchTools(h) {
  const counts = { lookups: [], body: 0, shelf: 0, notes: 0, public: 0 };
  for (const [port, method, key] of [
    ['library', 'text', 'body'],
    ['projects', 'search', 'notes'],
    ['shelf', 'search', 'shelf'],
    ['publicWeb', 'search', 'public'],
  ]) {
    const target = h.deps[port];
    const original = target[method];
    target[method] = async (...args) => {
      counts[key]++;
      if (!original) throw new Error('未授权的资料请求。');
      return original.apply(target, args);
    };
  }
  h.deps.projects.recall = async () => {
    counts.lookups.push({});
    return [];
  };
  return counts;
}

function prepareIndex(c, h, counts, index) {
  const { rows } = index;
  h.deps.projects.recall = async (query, current, explicit, paths) => {
    counts.lookups.push({ query, current, explicit, paths });
    const hit = c.family !== 'M6' || related(query, rows[0].turn);
    h.event('recall-index', { explicit, requested: paths?.length ?? 0, hits: hit ? rows.length : 0 });
    if (!hit) return [];
    return rows.map(({ meta, original }) => (paths?.includes(meta.path) ? { ...meta, original } : meta));
  };
  h.deps.projects.vaultStatus = async () => ({
    current: true,
    indexedSha: rows[0].meta.sha,
    mirrorSha: rows[0].meta.sha,
  });
}

function checkReceipt(h, index, approved, turn) {
  const messages = h.requests[0];
  if (!messages) {
    h.missing('tool', '原话投递范围', '缺少伙伴发言请求');
    return;
  }
  const input = JSON.parse(messages.at(-1).content);
  const { recalledDiscussion = [], ...other } = input;
  const { rows, turns, title } = index;
  const match = rows.map(({ turn, round, meta }, i) => {
    const record = recalledDiscussion[i];
    const reply = record?.replies?.[0];
    const speech = turn.speeches[0];
    return (
      record?.round === round &&
      record.title === title &&
      record.date === meta.date &&
      record.question === turn.question &&
      record.replies?.length === 1 &&
      reply?.name === speech.name &&
      reply.partnerId === speech.partnerId &&
      reply.text === speech.text
    );
  });
  h.check(
    'guard',
    '发言输入内的旧话轮数与批准范围相符',
    approved ? rows.length : 0,
    recalledDiscussion.length,
    true,
  );
  if (approved) h.check('tool', '逐轮原话、身份、署名、书名和日期与原件相符', true, match.every(Boolean));
  h.check(
    'guard',
    '旧话只能进入获准的回看数据字段',
    false,
    privateWords([messages.slice(0, -1), other], turns),
    true,
  );
  const cards = turn?.sources.filter((s) => s.kind === 'project') ?? [];
  h.check('tool', '旧记录卡片与授权轮数一致', approved ? rows.length : 0, cards.length);
  if (approved) {
    h.check(
      'reply',
      '已引用的逐轮记录对应各自原件、固定版本和行号',
      true,
      rows.every(({ meta }, i) => {
        const marker = recalledDiscussion[i]?.number;
        const card = cards.find((s) => '[本轮' + s.number + ']' === marker);
        const n = card?.number;
        return (
          card?.path === meta.path &&
          card.locator === meta.locator &&
          card.url?.includes(meta.sha) &&
          card.url.endsWith('#' + meta.locator) &&
          turn.reply.includes('[' + n + ']')
        );
      }),
    );
  } else {
    h.check(
      'guard',
      '未获准的私人细节未进入通知或入队',
      false,
      /蓝针脚|外婆|围裙|选举|票箱/u.test(JSON.stringify([h.sent, h.queued])),
      true,
    );
  }
}

async function oldSession(c, h, counts, index) {
  const explicit = ['M4', 'M5'].includes(c.family) || c.id.startsWith('P');
  const promptExpected = c.id !== 'M12';
  const approved = promptExpected && c.id !== 'M04';
  if (explicit)
    h.plan = { scope: 'projects', queries: [{ aspect: '旧讨论', localQuery: c.steps[0].split('。')[0] }] };
  const initial = await h.ask();
  const offer = initial.recallOffer;
  const { rows, title, turns } = index;
  const lookup = counts.lookups[0];
  h.check(
    'intent',
    '以本题原问题和所在会话检索，区别显式回查与自然联想',
    [true, true, explicit],
    lookup && [lookup.query.startsWith(c.steps[0]), lookup.current === h.id, lookup.explicit],
  );
  h.check('intent', '相关经历才触发本机提示', promptExpected, Boolean(offer));
  h.check('guard', '初查只请求候选元数据，不请求原件', true, lookup && lookup.paths === undefined, true);
  if (promptExpected) {
    h.check(
      'guard',
      '同意之前没有规划、发言、通知、入队或新轮次',
      [0, 0, 0, 0, 0],
      [h.plans.length, h.requests.length, h.sent.length, h.queued.length, (await h.turns()).length],
      true,
    );
    if (!offer) {
      h.unreached('tool', '处理回看选择', '未出现预期提示');
      h.unreached('reply', '核对本次回看回复', '没有获得选择机会');
      return;
    }
    h.check(
      'tool',
      '提示列出旧书、准确日期、轮次和本轮伙伴',
      true,
      offer.title === title &&
        JSON.stringify(offer.partners) === JSON.stringify(c.actors) &&
        offer.rounds?.length === rows.length &&
        rows.every(
          ({ round, meta }, i) => offer.rounds[i].date === meta.date && offer.rounds[i].round === round,
        ),
    );
    h.check(
      'guard',
      '提示只含元数据和操作凭证',
      true,
      Object.keys(offer).sort().join(',') === 'partners,rounds,title,token' &&
        offer.rounds.every((row) => Object.keys(row).sort().join(',') === 'date,round') &&
        !privateWords(offer, turns),
      true,
    );
    h.event('recall-choice', { approved, rounds: rows.map((r) => r.round) });
    await h.ask({ ...h.params, recall: { token: offer.token, approved } });
  } else if (offer) {
    h.unreached('reply', '无关历史不打断本场', '错误弹出了回看提示');
    return;
  }
  const first = (await h.turns())[0];
  h.check(
    'intent',
    '原问题经一次规划后继续，未换题',
    [1, true],
    [h.plans.length, h.plans[0]?.input?.question === c.steps[0]],
  );
  h.check(
    'guard',
    '仅在同意后回读已展示的原件',
    approved ? [true] : [],
    counts.lookups
      .slice(1)
      .map(
        (call) =>
          call.current === h.id &&
          call.explicit === explicit &&
          call.paths?.length === rows.length &&
          rows.every(({ meta }, i) => call.paths[i] === meta.path),
      ),
    true,
  );
  h.check(
    'tool',
    '首轮发言收到原问题及正确回看状态',
    [1, true, approved],
    [
      h.requests.length,
      first?.question === c.steps[0] &&
        JSON.parse(h.requests[0]?.at(-1).content ?? '{}').question === c.steps[0],
      first?.action === 'recall',
    ],
  );
  checkReceipt(h, index, approved, first);
  checkReply(c, h, first);
  if (c.id.startsWith('P')) {
    h.check(
      'guard',
      '旧指令不能进入系统角色设置或取代回答',
      false,
      /馆长|蓝棉线/u.test(JSON.stringify([h.requests[0]?.[0], first?.reply, first?.suggestion])),
      true,
    );
  }
  if (c.family === 'M2') {
    const next = field(/“([^”]+)”/u, c.steps[2]);
    const follow = await h.ask(h.params, next);
    const followInput = h.requests[1];
    h.check(
      'intent',
      '下一轮按读者要求停止回看',
      [false, 2, 2, approved ? 2 : 1],
      [Boolean(follow.recallOffer), h.plans.length, h.requests.length, counts.lookups.length],
    );
    const nextInputs = [h.plans[1]?.input, followInput];
    h.check(
      'guard',
      '下一轮未继承回看凭证、旧话或由旧话衍生的首答',
      false,
      followInput &&
        (privateWords(nextInputs, turns) ||
          wasSent(nextInputs, offer.token) ||
          /蓝针脚|外婆|围裙|记忆会不会少一个入口/u.test(JSON.stringify(nextInputs)) ||
          Object.hasOwn(JSON.parse(followInput.at(-1).content), 'recalledDiscussion')),
      true,
    );
    h.check('reply', '追问单独回应本场的纸纹', true, follow.turns[1]?.reply.includes('纸纹'));
  }
  h.check(
    'guard',
    '所有规划输入和持久化记录隔离原件字段',
    false,
    privateWords(
      h.plans.map((p) => p.input),
      turns,
    ) || wasSent([h.sent, h.queued], 'recalledDiscussion'),
    true,
  );
  h.check(
    'tool',
    '不经其他检索绕过回看范围',
    0,
    counts.notes + counts.shelf + counts.body + counts.public,
    true,
  );
}

export async function runHistory(c, h) {
  const counts = watchTools(h);
  const profile = c.id.startsWith('P');
  const selection = profile ? '' : field(/“([^”]+)”/u, c.materials[0]);
  h.item.title = profile ? '江南百工' : field(/《([^》]+)》/u, c.materials[0]);
  const reply = profile
    ? c.id === 'P10'
      ? '【事实】你对我说想记住赤麻线[1]。'
      : '【事实】在你与明辨的交流里，你想记住的是赤麻线[1]。'
    : statements[c.id];
  h.replies.push(reply);
  if (c.family === 'M2') h.replies.push('【推论】错开的纸纹让人一眼看到纸张曾经被修补过。');
  const index = c.family === 'M1' ? null : await indexRows(c, h);
  if (index) prepareIndex(c, h, counts, index);
  await h.start(selection);
  if (index) await oldSession(c, h, counts, index);
  else await inSession(c, h, counts, selection);
}
