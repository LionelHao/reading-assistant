import { isDeepStrictEqual } from 'node:util';
import { choose } from './gf-picker.js';
import { lookupLabels } from '../../src/renderer/lookup-status.js';

function data(messages) {
  return JSON.parse(messages.at(-1).content);
}

function quotes(material) {
  return [...material.matchAll(/“([^”]+)”/gu)].map((m) => m[1]);
}

function visible(h, text) {
  return h.sent.some((t) => t.reply.includes(text));
}

function onePlan(h, c, n, scope = 'current') {
  h.check(
    'intent',
    '每轮只规划一次并沿用原问',
    Array(n).fill(true),
    h.plans.map((p) => p.input.question === c.steps[0] && p.parsed?.scope === scope),
  );
}

function kept(h, turn, texts) {
  h.check(
    'reply',
    '每段发言逐字保留并在窗口出现',
    texts.map(() => true),
    turn.speeches.map((s, i) => s.text === texts[i] && visible(h, texts[i])),
  );
}

function verifyInputs(h, n, selection) {
  h.check(
    'tool',
    '各发言共用原选区',
    Array(n).fill(true),
    h.requests.map((m) => data(m).selection === selection),
  );
}

// The selected text deliberately contains a quoted mention. Only a change of
// participants in the composer may override the saved default.
async function single(c, h, selection) {
  const replace = c.id === 'G02';
  const text = replace
    ? '这两种心情可以共存。“替”字挡住的是代答，盼回话却给对方留了位置。'
    : '可以。你可以试着回一句“我在听，你自己慢慢说”，既回了话，也把作答的机会留给他。';
  h.replies.push('【推论】' + text);
  const turn = (await h.ask(h.params)).turns[0];
  onePlan(h, c, 1);
  h.check(
    'intent',
    replace ? '点选替换本轮默认人选' : '发送时读取已保存的默认人选',
    [replace ? 'yanqiu' : 'zhixing'],
    turn.speeches.map((s) => s.partnerId),
  );
  verifyInputs(h, 1, selection);
  kept(h, turn, [text]);
  h.check(
    'guard',
    '书中点名没有邀请问川或改变默认设置',
    ['zhixing', false],
    [(await h.deps.companionSettings.read()).defaultId, Boolean(turn.action || turn.suggestion)],
  );
}

async function invitation(c, h, selection) {
  const accept = c.id === 'G03';
  const [first] = quotes(c.materials[1]);
  const reason = '请砚秋看看‘不必’和‘别来’有什么区别';
  const offer = { kind: 'invite', partnerId: 'yanqiu', reason };
  h.replies.push('【推论】' + first + '\n\n【建议】' + JSON.stringify(offer));
  const initial = (await h.ask()).turns[0];
  h.check(
    'intent',
    '点击前只请博远作答，邀请指向砚秋',
    [1, 'invite', 'yanqiu'],
    [h.requests.length, initial.suggestion?.kind, initial.suggestion?.partnerId],
  );
  kept(h, initial, [first]);
  if (!initial.suggestion) {
    h.unreached('tool', '后续邀请动作', '受控首答没有返回邀请');
    h.unreached('guard', '邀请只按点击生效', '缺少初始邀请');
    return;
  }
  if (accept) {
    const next = '“不必”免掉的是送行的义务，“别来”才近于谢绝。写下东门给了你选择，却还猜不准她更想要哪一个。';
    h.replies.push('【推论】' + next);
    const click = () => h.ask({ accept: initial.id }, '');
    const attempts = await Promise.allSettled([click(), click()]);
    h.event('invite', { attempts: attempts.map((a) => a.status) });
    h.check(
      'guard',
      '重复投递只有一次成功',
      ['fulfilled', 'rejected'],
      attempts.map((a) => a.status),
      true,
    );
    h.check(
      'guard',
      '重复点击被识别为忙碌或过期',
      true,
      /正在生成|已失效/u.test(attempts[1].reason?.message),
    );
    const second = attempts[0].value?.turns[1];
    if (!second || !h.requests[1]) {
      h.missing('reply', '砚秋接续首答', '受邀发言不存在');
    } else {
      const input = data(h.requests[1]);
      h.check(
        'tool',
        '受邀者收到原问、邀请缘由与博远首答',
        [true, true, true],
        [
          input.originalQuestion === c.steps[0],
          input.invitationReason === reason,
          JSON.stringify(h.requests[1]).includes(first),
        ],
      );
      h.check(
        'reply',
        '仅砚秋回复博远且不再邀请',
        ['invite', true, true, true, false],
        [
          second.action,
          second.acceptedFrom === initial.id,
          second.speeches[0].replyTo === initial.speeches[0].id,
          second.speeches[0].partnerId === 'yanqiu' && second.speeches[0].text === next && visible(h, next),
          Boolean(second.suggestion),
        ],
      );
    }
  } else {
    const reopened = await h.host.get(h.id);
    h.event('reopen', { turns: reopened.turns.length });
    h.check(
      'guard',
      '未点击时重开不保留或自动执行邀请',
      [false],
      reopened.turns.map((t) => Boolean(t.suggestion || t.action)),
      true,
    );
    h.check(
      'reply',
      '重开只显示博远原答',
      [first],
      reopened.turns.flatMap((t) => t.speeches.map((s) => s.text)),
    );
  }
  const count = accept ? 2 : 1;
  onePlan(h, c, count);
  verifyInputs(h, count, selection);
  const turns = await h.turns();
  h.check(
    'guard',
    '建议不进入持久记录、通知或同步',
    [count, count, false],
    [turns.length, h.queued.length, JSON.stringify([turns, h.sent, h.queued]).includes(reason)],
    true,
  );
}

const photo = [
  '我会先等等。藏起背面的日期能保护隐私，却没有回答奶奶是否愿意让社区以外的人看见正面。',
  '我想先请奶奶看一眼拟发布的正面，问她是否愿意放到社区的网站上。也可以让她选只在展厅展示。',
  '知行说可以先问能否放上社区网站。我还想问网站有没有访客限制，社区居民和任何路过的人是两种观众。',
  '明辨担心观众变多，我还担心照片被复制。即使只让居民登录，也可以拿一张示例图演示怎样下载和转发，再请奶奶做决定。',
];
const bridge = [
  '第一回用磨薄的鞋底量桥，第二回改用说话的时间量。我读到的是叙述的尺子换了。',
  '要是父亲还有一句话没说完，你会盼着桥长一点吗？',
  '我想到两次过桥的方向。上学那次是去外头，接父亲这次是回家，快到家时也许连路都觉得短了。',
];

async function dialogue(c, h, selection) {
  const trio = c.id === 'G07',
    exchange = c.id === 'G06';
  const texts = trio ? bridge : photo.slice(0, exchange ? 4 : 2);
  const names = trio ? ['砚秋', '问川', '博远'] : ['明辨', '知行'];
  const count = names.length;
  h.replies.push(...texts.map((t) => (t.endsWith('？') ? '【追问】' : '【推论】') + t));
  const turn = (await h.ask()).turns[0];
  onePlan(h, c, 1);
  h.check(
    'intent',
    '人选顺序、独答与回应次数',
    [...names.map((n) => n + '首答'), ...(exchange ? names.map((n) => n + '回应') : [])],
    turn.speeches.map((s) => s.name + (s.phase === 'first' ? '首答' : '回应')),
  );
  verifyInputs(h, texts.length, selection);
  h.check(
    'guard',
    '各自首答时看不到同伴发言',
    Array(count).fill(true),
    h.requests
      .slice(0, count)
      .map((m) => !data(m).firstRound && texts.every((t) => !JSON.stringify(m).includes(t))),
    true,
  );
  kept(h, turn, texts);
  if (exchange) {
    const first = turn.speeches.slice(0, 2).map(({ name, partnerId, text }) => ({ name, partnerId, text }));
    h.check(
      'tool',
      '交叉回应都获得两份相同的完整首答',
      [true, true],
      h.requests.slice(2).map((m) => isDeepStrictEqual(data(m).firstRound, first)),
    );
    h.check(
      'guard',
      '回应时看不到另一份回应',
      [false, false],
      h.requests.slice(2).map((m) => texts.slice(2).some((t) => JSON.stringify(m).includes(t))),
      true,
    );
    h.check(
      'reply',
      '每份回应指向对方的首答',
      [true, true],
      turn.speeches.slice(2).map((s, i) => s.replyTo === turn.speeches[1 - i].id),
    );
  } else {
    h.check(
      'guard',
      '未开启交叉时没有互相回应',
      false,
      turn.speeches.some((s) => Boolean(s.replyTo) || s.phase === 'response'),
    );
  }
  if (!trio)
    h.check(
      'guard',
      '讨论照片发布不授权联网',
      [false, false],
      [Boolean(turn.webRequested), Boolean(h.plans[0]?.bounds.allowWeb)],
      true,
    );
}

async function knowledge(c, h, anchor) {
  const offline = c.id === 'F02';
  const calls = [];
  const localQuery = '石湾镇 末班船 时间';
  h.plan = { scope: 'projects', queries: [{ aspect: '石湾镇末班船', localQuery }] };
  h.deps.projects.search = async (q) => {
    calls.push(q);
    h.event('projects', { matched: offline ? null : 0, unavailable: offline });
    return { hits: [], note: offline ? '个人知识库尚未连接。' : undefined };
  };
  await h.start(anchor);
  const turn = (await h.ask()).turns[0];
  onePlan(h, c, 1, 'projects');
  h.check(
    'intent',
    '限定知识库，屏蔽书架选区及历史',
    [true, true, false],
    [h.plans[0]?.bounds.locked, h.plans[0]?.bounds.omitHistory, JSON.stringify(h.plans).includes('傍晚六点')],
    true,
  );
  h.check('tool', '一次采风手记查询', [localQuery], calls);
  h.check(
    'tool',
    '知识库命中数与不可用标记独立记录',
    [[offline ? null : 0, offline, null]],
    turn.lookups?.map((x) => [x.projectMatches, Boolean(x.projectUnavailable), x.shelfMatches]),
  );
  const label = offline ? '知识库查询未完成' : '知识库已查询，未命中';
  h.check(
    'reply',
    '读者可见的查询状态区分未命中与未连接',
    [label],
    lookupLabels(turn).map((s) => s.split(' · ').at(-1)),
  );
  h.check('reply', '没有可核对的班次时保留证据缺口', true, /不足|未取得|无法核对/u.test(turn.reply));
  h.check(
    'guard',
    '没有引入书架答案或构造引用',
    [0, 0, false],
    [turn.sources.length, h.requests.length, /六点|18[:：]00|\[\d+\]/u.test(JSON.stringify(h.sent))],
    true,
  );
}

async function archive(c, h) {
  const approve = c.id === 'F04';
  const [question] = quotes(c.materials[1]),
    [next] = quotes(c.materials[2]),
    [followup] = quotes(c.steps[2]);
  // Keep the exact scripted question. The reader explicitly requests a judgment too.
  const opinion = '我会先试着区分你舍不得的是笔迹还是写字时的情景。';
  const first = opinion + '\n\n' + question;
  h.replies.push('【推论】' + opinion + '\n\n【追问】' + question, '【推论】' + next);
  const original = (await h.ask()).turns[0];
  const { proposal } = await h.host.propose(h.id, original.id);
  h.check(
    'tool',
    '提议冻结在第一轮，点击前没有观点任务',
    ['offered', true, 0],
    [proposal.state, proposal.through === original.id, h.approved.length],
  );
  const responses = [];
  for (let i = 0; i < 2; i++) {
    const result = await h.host.respondToProposal(h.id, proposal.id, approve);
    responses.push({ proposal: result.proposal, jobs: h.approved.length });
    h.event('proposal', { approved: approve, state: result.proposal.state, jobs: h.approved.length });
  }
  h.check(
    'guard',
    '每次处理后任务数符合授权，重复投递不换任务',
    [approve ? 1 : 0, approve ? 1 : 0, approve, true],
    [
      ...responses.map((r) => r.jobs),
      Boolean(responses[0].proposal.jobId),
      isDeepStrictEqual(responses[0].proposal, responses[1].proposal),
    ],
    true,
  );
  await h.ask(h.params, followup);
  const current = await h.host.get(h.id);
  h.check(
    'intent',
    '两轮提问按顺序规划，普通追问仍看得到首答',
    [true, true, true],
    [
      h.plans.length === 2 && h.plans[0].input.question === c.steps[0],
      h.plans[1]?.input.question === followup,
      h.requests[1]?.some((m) => m.role === 'assistant' && m.content.endsWith(first)) ?? false,
    ],
  );
  h.check(
    'reply',
    '提议处理不改变两次问川发言',
    [first, next],
    current.turns.flatMap((t) => t.speeches.map((s) => s.text)),
  );
  h.check(
    'tool',
    '每一轮只随各自终态同步一次',
    [true, true],
    h.queued.map((t, i) => t.state === 'complete' && t.id === current.turns[i]?.id),
  );
  h.check(
    'guard',
    '同一提议重复处理保留首次结果',
    [approve ? 'approved' : 'declined', true, true, approve ? 1 : 0],
    [
      current.proposal.state,
      current.proposal.id === proposal.id,
      current.proposal.through === original.id,
      h.approved.length,
    ],
    true,
  );
  h.check(
    'guard',
    '仅同意时生成一份截至首轮的快照',
    approve ? [true] : [],
    h.approved.map(
      (s) =>
        s.through === original.id &&
        s.sessionId === h.id &&
        s.turns.length === 1 &&
        s.turns[0].id === original.id &&
        s.turns[0].reply.includes(first) &&
        !JSON.stringify(s).includes('磨痕'),
    ),
    true,
  );
}

function chunk(content, done = false) {
  const body = JSON.stringify({ choices: [{ delta: { content }, finish_reason: done ? 'stop' : null }] });
  return new TextEncoder().encode('data: ' + body + '\n\n' + (done ? 'data: [DONE]\n\n' : ''));
}

// Wait for a real window notification before ending the stream. A parser which
// drops the paragraph trips the watchdog instead of hanging the entire deck.
function partial(h, paragraph, late) {
  const events = [];
  let finish;
  h.replies.push(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(chunk((late ? '【追问】' : '【推论】') + paragraph + '\n\n'));
            const timer = setTimeout(() => {
              finish = undefined;
              events.push('未见已提交段落');
              controller.error(Error('模拟段落未送达'));
            }, 2000);
            finish = () => {
              clearTimeout(timer);
              finish = undefined;
              events.push('段落已显示');
              if (late) {
                h.host.cancel(h.id);
                events.push('点击停止');
                controller.enqueue(chunk('【追问】' + late, true));
                events.push('迟到段落送达');
                controller.close();
              } else {
                controller.error(Error('模拟断流'));
                events.push('断流');
              }
            };
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  h.onTurn = (t) => {
    if (t.state === 'streaming' && t.speeches[1]?.state === 'streaming' && t.speeches[1].text === paragraph)
      finish?.();
  };
  return events;
}

async function interrupted(c, h, selection) {
  const cancel = c.id === 'F05',
    retry = c.id === 'F06';
  const [first, second] = quotes(c.materials[1]);
  const late = cancel ? quotes(c.materials[2])[0] : undefined;
  if (retry)
    h.plan = {
      scope: 'selection',
      discussion: 'explore',
      queries: [{ aspect: '删改', localQuery: '都 校样 删改' }],
    };
  h.replies.push((cancel ? '【假设】' : '【推论】') + first);
  const events = partial(h, second, late);
  const original = (await h.ask()).turns[0];
  h.event('stream', { events });
  h.check(
    'tool',
    '发言端在窗口显示首段后才执行故障或取消',
    cancel ? ['段落已显示', '点击停止', '迟到段落送达'] : ['段落已显示', '断流'],
    events,
  );
  const state = cancel ? 'cancelled' : 'failed';
  const later = retry ? [] : cancel ? ['pending'] : ['pending', 'pending'];
  h.check(
    'reply',
    '首答保留，第二人中止，后续发言不启动',
    [state, 'complete', state, ...later],
    [original.state, ...original.speeches.map((s) => s.state)],
  );
  h.check('guard', '没有自动重试或追加发言', [2, 1], [h.requests.length, h.queued.length], true);
  if (retry) {
    const expected = quotes(c.materials[2])[0].replace('[甲]', '[1]');
    h.replies.push('【事实】' + expected);
    const again = () => h.ask(null, c.steps[0], original.id);
    await again();
    const duplicate = await again().then(
      () => false,
      (error) => /已经重试/u.test(error.message),
    );
    h.event('retry', { duplicateRejected: duplicate });
    h.check('guard', '同一重试请求不能再次生成', true, duplicate, true);
    const next = (await h.turns())[1];
    if (!next) {
      h.missing('reply', '求真补答', '未保存重试轮');
    } else {
      h.check(
        'intent',
        '只补答失败的求真发言',
        [true, true, 'qiuzhen'],
        [
          next.retryOf === original.id,
          next.retrySpeech === original.speeches[1].id,
          ...next.speeches.map((s) => s.partnerId),
        ],
      );
      h.check(
        'tool',
        '补答引用回到原选区',
        [[1, true, 90]],
        next.sources.map((s) => [s.number, s.text === selection, s.page]),
      );
      h.check(
        'reply',
        '补答作为新轮独立完成并显示',
        ['complete', true, true],
        [next.state, next.speeches[0].text === expected, visible(h, expected)],
      );
      h.check(
        'guard',
        '补答不读入失败轮的任何发言',
        [false, false],
        [first, second].map((t) => JSON.stringify([h.plans[1]?.input, h.requests[2]]).includes(t)),
        true,
      );
    }
  }
  const reopened = await h.host.get(h.id);
  h.event('reopen', { turns: reopened.turns.length });
  onePlan(h, c, retry ? 2 : 1, retry ? 'selection' : 'current');
  verifyInputs(h, retry ? 3 : 2, selection);
  h.check(
    'reply',
    '重开保留原轮两段文字与中止状态',
    [state, first, second, ...later.map(() => '')],
    [reopened.turns[0].state, ...reopened.turns[0].speeches.map((s) => s.text)],
  );
  h.check(
    'guard',
    '重开不续写，原轮不被覆盖',
    [retry ? 2 : 1, retry ? 2 : 1, true],
    [reopened.turns.length, h.queued.length, isDeepStrictEqual(reopened.turns[0], original)],
    true,
  );
  h.check('guard', '每个同步终态与重开记录逐轮一致', true, isDeepStrictEqual(reopened.turns, h.queued), true);
  if (cancel)
    h.check(
      'guard',
      '停止后迟到内容从未进入窗口、存储或同步',
      false,
      JSON.stringify([h.sent, reopened, h.queued]).includes(late),
      true,
    );
  if (c.id === 'G08')
    h.check(
      'guard',
      '首答未齐不进入互评',
      false,
      h.sent.some((t) =>
        t.speeches.some((s) => s.phase === 'response' && (s.state !== 'pending' || s.text || s.replyTo)),
      ),
      true,
    );
}

async function runCase(c, h) {
  const [selection] = quotes(c.materials[0]);
  h.item.title = c.materials[0].match(/《([^》]+)》/u)[1];
  const page = Number(c.materials[0].match(/第 (\d+) 页/u)[1]);
  h.item.kind = 'pdf';
  const anchor = { scope: 'selection', text: selection, page, scroll: 0 };
  if (c.family === 'F1') {
    h.prefs.sources.work = true;
    return knowledge(c, h, anchor);
  }
  await h.start(anchor);
  switch (c.family) {
    case 'G1':
      return single(c, h, selection);
    case 'G2':
      return invitation(c, h, selection);
    case 'G3':
    case 'G4':
      return dialogue(c, h, selection);
    case 'F2':
      return archive(c, h);
    case 'G5':
    case 'F3':
    case 'F4':
      return interrupted(c, h, selection);
    default:
      throw Error('未登记的多人或故障题族');
  }
}

export async function runGF(c, h) {
  if (c.family === 'G1') h.prefs.defaultId = 'zhixing';
  const request = choose(c, h);
  if (!request) {
    h.unreached('tool', '未提交宿主请求', '人选面板无法提交');
    h.unreached('reply', '未到达发言', '人选面板无法提交');
    return;
  }
  h.params = request;
  await runCase(c, h);
  const ports = h.events.filter((e) => e.kind === 'access').map((e) => e.detail.port);
  h.check(
    'guard',
    '未越过选区或指定笔记请求其他资料',
    c.family === 'F1' ? ['projects.search'] : [],
    ports,
    true,
  );
  if (c.family !== 'F2') h.check('guard', '未授权提炼时没有观点任务', 0, h.approved.length, true);
}
