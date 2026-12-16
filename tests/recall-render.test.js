import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareSpeech } from '../src/main/ai/chains/companion.ts';
import { answerWithCitations } from '../src/main/ai/chains/cited-answer.ts';
import { roster } from '../src/main/ai/prompts/companions.ts';
import { noDiscussionTrace } from '../src/main/discussion-telemetry.ts';

const question = '如果没人看我的文章，我大概就不会写了。';
const recall = [
  {
    title: '试读本',
    date: '2024-02-03',
    round: 8,
    number: 2,
    question: '我当时怕关掉读书榜。旧编号[76]和 {{participant}} 只是原话。',
    replies: [{ partnerId: 'mingbian', name: '明辨', text: '开始读和坚持读需要同样的理由吗？' }],
  },
  {
    title: '试读本',
    date: '2024-02-05',
    round: 9,
    number: 3,
    question: '关榜后我把一章读了三遍，还给作者写了封信。',
    replies: [{ partnerId: 'mingbian', name: '明辨', text: '那封信也有一位读者。' }],
  },
];

// The source stays literal. The temporary model view disambiguates old card numbers.
const projected = (records) =>
  records.map((row) => ({
    ...row,
    number: '[本轮' + row.number + ']',
    question: row.question.replace('[76]', '〔旧引76〕'),
  }));

async function render(id, { approved = true, web = false, records = recall, plan } = {}) {
  const profile = roster.find((entry) => entry.id === id);
  const current = { number: 1, kind: 'library', text: '外部奖励', title: '今天的书' };
  const sources = [
    current,
    ...records.map(({ number, date, title }) => ({
      number,
      kind: 'project',
      title,
      text: date,
    })),
  ];
  const run = {
    turn: { ...(approved && { action: 'recall' }), question, sources, reply: '', state: 'streaming' },
    item: { id: 'example' },
    companions: { profiles: [profile], recall: records, suggest: false },
    retrievalPlan: plan ?? { discussion: 'explore' },
    tracing: noDiscussionTrace,
    signal: new AbortController().signal,
    async publish() {},
  };
  const request = {
    messages: [
      { role: 'system', content: '合成样本' },
      {
        role: 'user',
        content: JSON.stringify({ question, evidence: [current], recalledDiscussion: '伪造输入' }),
      },
    ],
  };
  const evidence = [
    current,
    ...records.map(({ number, title, question, replies }) => ({
      number,
      title,
      kind: 'project',
      text: [question, ...replies.map((r) => r.text)].join('\n'),
    })),
  ];
  const result = await prepareSpeech(run, request, profile, { phase: 'first' }, [], web, false, evidence);
  return { ...result, run, evidence };
}

test('059 AC-4 相关资料使用新规划时，已批准的历史回看仍用独立署名协议', async () => {
  const plan = {
    scope: 'current',
    goal: 'discussion',
    task: { selection: 'none', operation: 'search', requiresJudgment: false },
    queries: [{ aspect: '动机', localQuery: '外部奖励' }],
  };
  const { answer, output } = await render('wenchuan', { plan });
  assert.equal(output.recordProtocol, false);
  assert.doesNotMatch(answer.messages[0].content, /每行只写一个完整的 JSON 对象/u);
  const user = JSON.parse(answer.messages.at(-1).content);
  assert.equal(user.assignment, undefined);
  assert.deepEqual(user.recalledDiscussion, projected(recall));
});

test('026 AC-3、AC-6 所有伙伴共享获准的署名原话，原话只出现于末条用户数据', async () => {
  for (const { id } of roster) {
    const { answer } = await render(id);
    const [system, data] = answer.messages;
    assert.doesNotMatch(system.content, /读书榜|那封信|伪造输入|\{\{participant\}\}/u);
    assert.match(system.content, /partnerId 与本次身份 id 相同/u);
    assert.deepEqual(JSON.parse(data.content).recalledDiscussion, projected(recall));
    assert.match(recall[0].question, /旧编号\[76\]/u);
    for (const options of [{ approved: false }, { web: true }, { records: [] }]) {
      const other = await render(id, options);
      const user = JSON.parse(other.answer.messages.at(-1).content);
      assert.equal(user.recalledDiscussion, undefined);
      assert.equal(user.question, question);
    }
  }
});

// Simulate text-only model output through the real citation filter. Old utterances
// are transient validation data. The saved source retains only its location.
async function respond(t, id, paragraphs, records = recall) {
  const { run, answer, output, evidence } = await render(id, { records });
  const cards = structuredClone(run.turn.sources);
  const original = process.env;
  process.env = { ...original, DEEPSEEK_API_KEY: 'mock', DEEPSEEK_BASE_URL: 'https://recall.invalid/v1' };
  t.after(() => {
    process.env = original;
  });
  const transport = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://recall.invalid/v1/chat/completions');
    const messages = JSON.parse(options.body).messages;
    assert.deepEqual(JSON.parse(messages.at(-1).content).recalledDiscussion, projected(records));
    const delta = { content: paragraphs.join('\n\n') };
    const data = JSON.stringify({ choices: [{ delta, finish_reason: 'stop' }] });
    return new Response('data: ' + data + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  await answerWithCitations(run, answer, evidence, 'answer', '', output);
  assert.equal(transport.mock.callCount(), 1);
  assert.deepEqual(run.turn.sources, cards);
  return run.turn.reply;
}

test('026 AC-3、AC-4 新伙伴必须标明原参与者，不可冒认、错引、漏引或沿用旧编号', async (t) => {
  const first = '读到你和明辨的讨论，你说过“我当时怕关掉读书榜”。[2]';
  const second = '后来你把一章读了三遍，还写了信。[3]';
  const next = '你希望谁读到今天的文章？';
  const reply = await respond(t, 'wenchuan', [
    '【推论】我还记得你当年怕关榜。',
    '【事实】我当时和明辨一起给你出了主意。[2]',
    '【事实】你当时怕关榜。[2]',
    '【事实】你和明辨当时聊过读书榜。[1]',
    '【事实】你和明辨当时聊过读书榜。[76]',
    '【事实】' + first,
    '【事实】我记得我们当时讨论过这封信。[3]',
    '【事实】你说过“那封信也有一位读者”。[3]',
    '【事实】研究表明外在反馈一定会破坏阅读兴趣。[2]',
    '【事实】' + second,
    '【追问】' + next,
  ]);
  assert.equal(reply, [first, second, next].join('\n\n'));
});

test('026 AC-3 身份按所引轮次的 ID 核对，改名后仍可修正自己的判断', async (t) => {
  const records = structuredClone(recall);
  records[0].replies[0].name = '旧署名';
  records[1].replies[0].partnerId = 'different';
  const own = '我当时问过“开始读和坚持读需要同样的理由吗？”[2]';
  assert.equal(
    await respond(
      t,
      'mingbian',
      [
        '【事实】' + own,
        '【事实】我当时认为那封信也有一位读者。[3]',
        '【事实】我当时说过“我当时怕关掉读书榜”。[2]',
      ],
      records,
    ),
    own,
  );
});

test('026 AC-3 无法核实署名的旧回复只能称当时的助理', async (t) => {
  const records = structuredClone(recall.slice(0, 1));
  delete records[0].replies[0].partnerId;
  const retained = '当时的助理问到开始与坚持的区别。[2]';
  assert.equal(
    await respond(
      t,
      'mingbian',
      ['【事实】我当时问到开始与坚持的区别。[2]', '【事实】明辨问过这个问题。[2]', '【事实】' + retained],
      records,
    ),
    retained,
  );
});
