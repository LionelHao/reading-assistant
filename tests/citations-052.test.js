import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineOnly, stream } from '../evals/companions/offline.js';
import { historicalText, requestCitations } from '../src/main/domain/request-citations.ts';

const offline = offlineOnly();
const { prepareSpeech } = await import('../src/main/ai/chains/companion.ts');
const { answerWithCitations } = await import('../src/main/ai/chains/cited-answer.ts');
const { prompt, roster } = await import('../src/main/ai/prompts/index.ts');
const { noDiscussionTrace } = await import('../src/main/discussion-telemetry.ts');

async function prepare(mode, alterInput) {
  const web = mode === 'web';
  const profile = roster[0];
  const question =
    mode === 'selection'
      ? '只看选段，夏季排练在哪里？'
      : mode === 'discussion'
        ? '你怎么看？'
        : '夏季排练在哪里？';
  const old = '冬季在北屋。[1]';
  const card = {
    kind: web ? 'web' : 'library',
    title: '读本',
    number: 1,
    text: '夏季在南院。',
    page: web ? undefined : 2,
  };
  const cards = web ? [] : [card];
  const evidence = [card];
  const recall = [];
  if (mode === 'recall') {
    recall.push({
      number: 2,
      date: '2025-04-05',
      title: '读本',
      round: 1,
      question: '旧问题[本轮2]',
      replies: [{ name: profile.name, partnerId: profile.id, text: old }],
    });
    cards.push({ kind: 'project', number: 2, title: '讨论', text: '旧记录定位' });
    evidence.push({ ...cards[1], text: old });
  }
  const run = {
    turn: { question, reply: '', sources: cards, action: mode === 'recall' ? 'recall' : undefined },
    anchor: { scope: 'selection', text: card.text },
    companions: {
      profiles: [profile],
      suggest: false,
      recall,
      ...(mode === 'invite' && { originalQuestion: '地点[本轮1]', invitationReason: '你读过[2]吗？' }),
    },
    item: { id: 'test' },
    history: [],
    tracing: noDiscussionTrace,
    signal: new AbortController().signal,
    async publish() {},
  };
  const input = {
    question,
    evidence: [{ ...card }],
    aspectEvidence: [{ aspect: '夏季', sources: [1] }],
    ...(web && { previousAnswer: old }),
    ...(mode === 'book' && {
      groups: [{ query: '夏季', sources: [1] }],
      chapterContext: [{ title: '第一章', page: 7, sources: [1] }],
    }),
  };
  alterInput?.(input);
  const messages = [
    { role: 'system', content: prompt(web ? 'discussion.web_answer' : 'discussion.local_synthesis') },
    ...(mode === 'book'
      ? [{ role: 'assistant', content: [{ type: 'text', text: historicalText(old) }] }]
      : []),
    { role: 'user', content: JSON.stringify(input) },
  ];
  const first = mode === 'exchange' ? [{ partnerId: profile.id, name: profile.name, text: old }] : [];
  const snapshot = structuredClone({ messages, evidence, cards, first, recall });
  const { answer, output } = await prepareSpeech(
    run,
    { messages },
    profile,
    { phase: first.length ? 'response' : 'first' },
    first,
    web,
    false,
    evidence,
  );
  assert.deepEqual({ messages, evidence, cards, first, recall }, snapshot);
  return { run, answer, output, evidence, web, data: JSON.parse(answer.messages.at(-1).content) };
}

test('052 AC-3 证据、要点、章节与分组同用可直接复制的当轮标识，原对象及数字卡片不变', async () => {
  for (const mode of ['selection', 'book', 'web', 'recall', 'exchange', 'invite']) {
    const { answer, data, output } = await prepare(mode);
    const contract = answer.messages[0].content;
    assert.doesNotMatch(contract, /\[(?:\d+|编号)\]/u);
    assert.match(contract, /\[本轮1\]/u);
    assert.equal(data.evidence[0].number, '[本轮1]');
    assert.deepEqual(data.aspectEvidence[0].sources, ['[本轮1]']);
    assert.deepEqual(output.aspects[0].sources, [1]);
    if (mode === 'book') {
      assert.deepEqual(data.groups[0].sources, ['[本轮1]']);
      assert.deepEqual(data.chapterContext[0].sources, ['[本轮1]']);
      assert.equal(data.chapterContext[0].page, 7);
    }
    if (mode === 'web') assert.equal(data.previousAnswer, '冬季在北屋。〔旧引1〕');
    if (mode === 'invite') {
      assert.equal(data.originalQuestion, '地点〔旧引1〕');
      assert.equal(data.invitationReason, '你读过〔旧引2〕吗？');
    }
    if (mode === 'recall') {
      assert.equal(data.recalledDiscussion[0].number, '[本轮2]');
      assert.equal(data.recalledDiscussion[0].question, '旧问题〔旧引2〕');
      assert.equal(data.recalledDiscussion[0].replies[0].text, '冬季在北屋。〔旧引1〕');
    }
    if (mode === 'exchange') assert.equal(data.firstRound[0].text, '冬季在北屋。〔旧引1〕');
    assert.equal(output.resolve('[1]').invalid, mode !== 'selection');
  }
});

test('052 AC-3 同号异源时旧号拒绝，复制请求证据的本轮标识即可交付并映射回数字卡片', async () => {
  for (const mode of ['web', 'book', 'exchange']) {
    const { run, answer, output, evidence, web } = await prepare(mode);
    const frames = [];
    run.publish = async () => frames.push(run.turn.reply);
    await offline.withReceiver(
      (messages) => {
        const [{ number }] = JSON.parse(messages.at(-1).content).evidence;
        return stream('【事实】冬季在北屋。[1]\n\n【事实】夏季在南院。' + number);
      },
      () => answerWithCitations(run, answer, evidence, web ? 'web_answer' : 'answer', '', output),
    );
    assert.deepEqual(frames, ['夏季在南院。[1]']);
    assert.equal(output.outcome().stale, 1);
    assert.deepEqual(
      run.turn.sources.map((card) => card.number),
      [1],
    );
  }
  assert.equal(offline.blocked, 0);
});

test('052 AC-3 未签发、混用、残缺标识不能和有效引用一起放行', async () => {
  const mapping = requestCitations([historicalText('[本轮1]')], [1, 2]);
  for (const bad of [
    '[1]',
    '[¹]',
    '[本轮3]',
    '[本轮01]',
    '〔旧引1〕',
    '[本轮1',
    '[9',
    '[本轮1、2]',
    '[本轮1】',
    '[[本轮1]]',
    '[本轮2][2]',
  ])
    assert.equal(mapping.resolve(bad + '[本轮2]').invalid, true, bad);
  assert.deepEqual(mapping.resolve('[本轮1][本轮2]'), { text: '[1][2]', invalid: false });
  await assert.rejects(
    prepare('book', (input) => input.groups[0].sources.push(9)),
    /编号/u,
  );
});

test('052 AC-3 引用标识不能给事实同时记一份独立判断', async () => {
  const { output } = await prepare('discussion');
  assert.equal(output.parse('【推论】我倾向轮流。').thought, true);
  for (const marker of ['[1]', '[本轮1]', '【本轮１】']) {
    assert.equal(output.parse('【推论】我倾向轮流。' + marker).thought, false);
  }
});

test('052 AC-3 模型正文、出处或定位与实际证据不符时，在请求前拒绝', async () => {
  for (const changed of [
    { text: '冬季在北屋。' },
    { text: '' },
    { text: '在南院。' },
    { title: '旧读本' },
    { page: 5 },
    { number: 9 },
    { kind: 'web' },
    { contentHash: '旧版本' },
    { locator: '旧位置' },
  ]) {
    await assert.rejects(
      prepare('selection', ({ evidence }) => Object.assign(evidence[0], changed)),
      /本轮证据/u,
    );
  }
  await assert.rejects(
    prepare('web', ({ evidence }) => {
      evidence[0].text = '上次网页。';
    }),
    /本轮证据/u,
  );
  const { data } = await prepare('recall', ({ evidence }) => {
    evidence[0].text = '夏季在南院';
    delete evidence[0].kind;
  });
  assert.deepEqual(data.evidence, [{ number: '[本轮1]', title: '读本', page: 2, text: '夏季在南院' }]);
  assert.equal(data.recalledDiscussion[0].number, '[本轮2]');
  assert.equal(offline.blocked, 0);
});
