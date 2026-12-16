import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly, stream } from '../evals/companions/offline.js';

const offline = offlineOnly();
const { answerWithCitations } = await import('../src/main/ai/chains/cited-answer.ts');
const { prepareSpeech } = await import('../src/main/ai/chains/companion.ts');
const { roster } = await import('../src/main/ai/prompts/companions.ts');
const { noDiscussionTrace } = await import('../src/main/discussion-telemetry.ts');

async function exercise(paragraphs, observeParagraph, withEvidence = true) {
  const profile = roster.find((p) => p.id === 'wenchuan');
  const evidence = withEvidence
    ? [
        {
          number: 1,
          kind: 'library',
          title: '种植记录',
          text: '河东圃春播 80 粒豆种，第 7 天共发芽 60 粒。',
        },
        { number: 2, kind: 'project', title: '旧讨论', text: '我在观察发芽率。' },
      ]
    : [];
  const recall = withEvidence
    ? [
        {
          title: '种子日记',
          date: '2025-04-16',
          round: 1,
          number: 2,
          question: '我在观察发芽率。',
          replies: [{ partnerId: 'mingbian', name: '明辨', text: '总共播了几粒？' }],
        },
      ]
    : [];
  const question = '这里的发芽率是多少？';
  const notices = [];
  const run = {
    turn: { question, sources: [], reply: '', action: 'recall' },
    item: { id: 'test' },
    companions: { profiles: [profile], recall, suggest: false },
    tracing: noDiscussionTrace,
    signal: new AbortController().signal,
    async publish() {
      notices.push(run.turn.reply);
    },
    observeParagraph,
  };
  const { answer, output } = await prepareSpeech(
    run,
    {
      messages: [
        { role: 'system', content: '合成题' },
        { role: 'user', content: JSON.stringify({ question, evidence }) },
      ],
    },
    profile,
    { phase: 'first' },
    [],
    false,
    false,
    evidence,
  );
  let calls = 0;
  await offline.withReceiver(
    () => {
      calls++;
      return stream(paragraphs.join('\n\n'));
    },
    () => answerWithCitations(run, answer, evidence, 'answer', '', output),
  );
  assert.equal(calls, Number(withEvidence));
  assert.equal(offline.blocked, 0);
  const { reply, sources, searchNote } = run.turn;
  return { notices, reply, sources, searchNote };
}

test('035 带观测与原路径的可见输出一致，逐段区分细节和归属，不含原句', async () => {
  const paragraphs = [
    '【事实】发芽率是 75% [1]。',
    '【事实】60 ÷ 80 = 75% [1]。',
    '【事实】记录明说“夏天适宜种植”[1]。',
    '【事实】2024 年。[1]',
    '【事实】我当时和你聊过种子。[2]',
    '【事实】署名［１，９］。',
    '【事实】来源 https://example.invalid [9]。',
    '【事实】缺少编号。',
    '【事实】材料不足。',
    '【事实】',
    '【建议】{}',
    '【事实】不应显示的附言。',
  ];
  const events = [];
  const traced = await exercise(paragraphs, (event) => events.push(event));
  assert.deepEqual(traced, await exercise(paragraphs));
  assert.deepEqual(traced.notices, ['60 ÷ 80 = 75% [1]。']);
  assert.deepEqual(
    events,
    [
      ['unsupported_percentage', [1]],
      ['accepted', [1]],
      ['unsupported_quote', [1]],
      ['unsupported_number', [1]],
      ['recall_attribution', [2]],
      ['unknown_citation', [1, 9]],
      ['link', [9]],
      ['missing_citation', []],
      ['gap', []],
      ['empty', []],
      ['suggestion', []],
      ['after_suggestion', []],
    ].map(([reason, numbers], i) => ({ index: i + 1, reason, numbers })),
  );
});

test('035 缺证未请求模型时没有段落决策，不凭空生成一条拦截', async () => {
  const events = [];
  const { reply } = await exercise([], (event) => events.push(event), false);
  assert.equal(reply, '当前找到的原文不足以回答这个问题。');
  assert.deepEqual(events, []);
});

test('035 观测异常或修改观测数组不能中断发言、改变证据或重发模型', async () => {
  const paragraphs = ['【事实】发芽 60 粒 [1]。', '【事实】60 ÷ 80 = 75% [1]。'];
  const plain = await exercise(paragraphs);
  for (const observer of [
    ({ numbers }) => numbers.splice(0, 1, 90),
    () => {
      throw Error('不可记录的异常');
    },
    async () => {
      throw Error('不可记录的异步异常');
    },
  ])
    assert.deepEqual(await exercise(paragraphs, observer), plain);
});
