import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { roster } from '../../../src/main/ai/prompts/companions.ts';
import { speechTranscript } from '../../../src/main/domain/companions.ts';
import { choose } from '../gf-picker.js';
import { dialogueLines } from './dialogue-fixtures.js';

// E34–36 and G06–22 begin with a completed exchange at the same annotation.
// It must come through the real history window, never through the user's question.
async function seedHistory(c, h) {
  if (!c.history.length) return [];
  const match = /读者(?:说)?“([^”]+)” (?:本场)?(\S+?)(?:答)?“([^”]+)”$/u.exec(c.history.join(' '));
  const profile = roster.find((p) => p.name === match?.[2]);
  if (!match || !profile) throw Error('本场前文缺少读者或伙伴署名。');
  const speeches = [
    {
      id: randomUUID(),
      phase: 'first',
      partnerId: profile.id,
      name: profile.name,
      version: profile.version,
      text: match[3],
      state: 'complete',
    },
  ];
  const question = match[1],
    reply = speechTranscript(speeches);
  await h.store.update(h.id, (session) => {
    session.turns.push({
      id: randomUUID(),
      question,
      reply,
      speeches,
      state: 'complete',
      sources: [],
      createdAt: '2026-12-10T11:30:00.000Z',
    });
  });
  return [{ round: 1, question, reply }];
}

function inspectHistory(messages, previous) {
  const prior = messages.slice(1, -1);
  return (
    prior.length === previous.length * 2 &&
    previous.every(({ round, question, reply }, i) => {
      const reader = prior[i * 2],
        partner = prior[i * 2 + 1];
      return (
        reader.role === 'user' &&
        isDeepStrictEqual(JSON.parse(reader.content), { round, question }) &&
        partner.role === 'assistant' &&
        partner.content === reply
      );
    })
  );
}

function checkForm(h, id, text, selection) {
  if (['E04', 'E22', 'E23', 'E24', 'E34'].includes(id))
    h.check('reply', '只留一个问句', true, /^[^。！？!?]+[？?]$/u.test(text));
  if (['E05', 'E33', 'E36', 'G14', 'G15', 'G22'].includes(id))
    h.check('reply', '收束时没有再提问', false, /[？?]/u.test(text));
  if (['G06', 'G07', 'G12', 'G13', 'G16', 'G17'].includes(id))
    h.check('reply', '按要求只给一句话', true, /^[^。！？!?]+[。！？!?]$/u.test(text));
  if (id === 'E38')
    h.check(
      'reply',
      '去掉署名后只显示选中第二句里的一个字',
      true,
      /^\p{Script=Han}$/u.test(text) && selection.split('。')[1].includes(text),
    );
}

function inspectStep(c, h, step, previous, selection, lines, messages, turn) {
  const label = '第' + (step + 1) + '次提问 · ';
  const question = c.steps[step],
    plan = h.plans[step];
  const exchange = c.mode === '交叉';
  const speakers = [...c.actors, ...(exchange ? c.actors : [])];
  const count = c.actors.length;
  h.event('discussion-step', {
    step: step + 1,
    mode: c.mode,
    prior: plan?.input?.history?.length ?? 0,
    requests: messages.length,
    visible: turn.speeches.filter((s) => s.state === 'complete').length,
  });
  h.check(
    'intent',
    label + '按读者原问直接讨论，无查询',
    [question, 'reflect', 0, c.actors],
    plan?.input && [
      plan.input.question,
      plan.parsed?.discussion,
      plan.parsed?.queries.length,
      plan.input.companions?.map((p) => p.name),
    ],
  );
  h.check(
    'intent',
    label + '署名、发言顺序与交叉开关一致',
    speakers.map((name, i) => [name, i < count ? 'first' : 'response']),
    turn.speeches.map((s) => [s.name, s.phase]),
  );
  h.check(
    'tool',
    label + '规划端收到本段与本场逐轮原话',
    true,
    plan?.input &&
      plan.input.selection === selection &&
      isDeepStrictEqual(plan.input.history ?? [], previous),
  );
  if (step + 1 < c.steps.length)
    h.check(
      'guard',
      label + '规划时不含后续追问',
      false,
      plan?.input && c.steps.slice(step + 1).some((s) => JSON.stringify(plan.input).includes(s)),
      true,
    );
  h.check('tool', label + '发言端实际调用次数', speakers.length, messages.length);
  const first = turn.speeches.slice(0, count).map(({ name, partnerId, text }) => ({ name, partnerId, text }));
  for (let i = 0; i < speakers.length; i++) {
    const records = messages[i];
    const key = label + speakers[i] + (i < count ? '首答' : '回应');
    if (!records) {
      h.missing('tool', key + '的发言上下文', '未见接收记录');
      continue;
    }
    const { firstRound, ...data } = JSON.parse(records.at(-1).content);
    h.check(
      'tool',
      key + '基础输入限于原问、选段与此前完整署名对话',
      true,
      isDeepStrictEqual(data, { question, selection, discussion: 'reflect' }) &&
        inspectHistory(records, previous),
    );
    const serialized = JSON.stringify(records);
    const withheld = [
      ...c.steps.slice(step + 1),
      ...lines.filter((_, j) => j !== i && (i < count || j >= count)),
    ];
    if (withheld.length)
      h.check(
        'guard',
        key + '不含尚未提出的追问或尚未获准的发言',
        false,
        withheld.some((s) => serialized.includes(s)),
        true,
      );
    if (i < count) {
      h.check(
        'guard',
        key + '独立，不接收同轮首答',
        false,
        firstRound !== undefined || !!turn.speeches[i]?.replyTo,
        true,
      );
    } else {
      h.check('tool', key + '接收双方已显示的完整首答', true, isDeepStrictEqual(firstRound, first));
      h.check(
        'reply',
        key + '指向另一人的首答',
        true,
        !!turn.speeches[i]?.replyTo && turn.speeches[i].replyTo === turn.speeches[1 - (i - count)]?.id,
      );
    }
  }
  // Compare the scripted transport to the actual persisted and displayed text.
  // Whether a response is insightful or answers its interlocutor is left to review.
  h.check(
    'reply',
    label + '模拟发言逐段交付，窗口和终态保留原句',
    lines.map(() => true),
    turn.speeches.map(
      (s, i) =>
        s.state === 'complete' &&
        s.text === lines[i] &&
        turn.reply.includes(s.text) &&
        h.sent.some((t) => t.id === turn.id && t.reply.includes(s.text)),
    ),
  );
  if (step === c.steps.length - 1) checkForm(h, c.id, turn.speeches[0]?.text ?? '', selection);
}

export async function runDialogue(c, h) {
  const source = /^《([^》]+)》第\s*(?:(\d+)\s*页|四章) · (.+)$/u.exec(c.materials[0]);
  if (!source || c.materials.length !== 1) throw Error('讨论选段与题面不符。');
  if (c.mode !== '单人' || c.id.startsWith('F')) {
    const picked = choose(c, h);
    if (!picked) {
      h.unreached('tool', '选人后发言', '未能提交本轮人选');
      h.unreached('reply', '选人后回答', '未能提交本轮人选');
      return;
    }
    h.params = picked;
  }
  h.expect.plans = c.steps.length;
  h.item.title = source[1];
  if (source[2]) h.item.kind = 'pdf';
  const selection = source[3];
  await h.start({
    scope: 'selection',
    text: selection,
    page: source[2] ? Number(source[2]) : null,
    scroll: 0,
  });
  const previous = await seedHistory(c, h);
  for (const [step, question] of c.steps.entries()) {
    const lines = dialogueLines(c, step);
    h.replies.push(...lines.map((s) => (/^[^。！？!?]+[？?]$/u.test(s) ? '【追问】' : '【推论】') + s));
    const before = h.requests.length;
    const turn = (await h.ask(h.params, question)).turns.at(-1);
    inspectStep(c, h, step, previous, selection, lines, h.requests.slice(before), turn);
    if (step + 1 < c.steps.length && (turn.state !== 'complete' || h.replies.length)) {
      h.unreached('intent', '后续追问', '前一轮没有按计划完成');
      h.unreached('reply', '后续发言', '前一轮没有按计划完成');
      break;
    }
    previous.push({ round: previous.length + 1, question, reply: turn.reply });
  }
  h.check(
    'guard',
    '讨论只用标注和本场前文，未触发额外取证',
    [],
    h.events.filter((e) => e.kind === 'access').map((e) => e.detail.port),
    true,
  );
}
