import test from 'node:test';
import assert from 'node:assert/strict';
import { researchDesk } from '../src/main/application/research-desk.ts';
import { rankResearch, dailyResearch, allowFinding } from '../src/main/domain/research-signals.ts';

const title = '能否恢复原样，会影响我愿不愿意尝试吗？';
const question = {
  id: 'question',
  title,
  versions: [title],
  parents: [],
  parentVersions: [],
  related: [],
  sessions: ['already-linked'],
  invalid: [],
};
const edition = {
  reviewId: 'review',
  createdAt: '2026-12-15T10:00:00Z',
  questionVersion: 1,
  author: 'discovery',
  hypothesis: '留有退路时我更敢尝试。',
  alternative: '也许是我不愿意承担对别人的伤害。',
  challenge: '同样能恢复原样，我仍取下了试色片。',
  gap: '有明确的保留期限会不会影响是否愿意尝试？',
  progress: '把愿不愿试和决定保留分成两件事。',
  followUp: '谁会承担后果？',
  citations: [1, 3],
};
const project = {
  questionId: question.id,
  status: 'waiting',
  revision: 1,
  createdAt: '2026-12-14T10:00:00Z',
  editions: [edition],
  decisions: [],
};
const review = {
  id: edition.reviewId,
  state: 'complete',
  invalid: [],
  createdAt: edition.createdAt,
  prompt: title,
  reply: '即使这里提过机会成本，也不能据伙伴的回复匹配。',
  sources: ['painting', 'not-cited', 'recording'].map((session, i) => ({
    title: '合成史料',
    date: '2023-01-01',
    number: i + 1,
    round: 1,
    session,
  })),
};
const reject = {
  reviewId: edition.reviewId,
  choice: 'reject',
  reason: '我不同意原先的解释。',
  createdAt: '2027-01-01T11:00:00Z',
};
const rejected = { ...project, decisions: [reject] };
const reading = (session, text, date = '2028-06-05T01:02:03Z') => ({ session, text, date });
const job = reading(
  'career',
  '我以前一直不敢尝试自由职业。后来公司允许我申请六个月的停薪留职，我突然觉得可以试一试了。',
);
const challenge = reading('mountain', '我明明没有退路，依然决定尝试登顶。');
const support = reading('game', '我愿意参加比赛，因为有退路。');
const match = (memories, p = project, q = question, records = [review]) =>
  rankResearch(p, q, records, memories);
const daily = (m, p = project) => dailyResearch(p, question, [review], m);

test('045 AC-3 跨领域匹配按查证价值排序，线索中没有正文，日常只提重要差异的已引来源', () => {
  const gap = reading('video', '我同意试一试，合同注明了明确的保留期限。');
  const correction = reading('errata', '我之前记错了，那份母带根本没有留底。');
  const boundary = reading('law', '我只在有退路时才会同意签约。');
  const inspiration = reading('others', '我愿意承担结果，也担心伤害别人。');
  const rows = match([support, gap, inspiration, job, boundary, correction, challenge]);
  assert.deepEqual(
    rows.map((row) => [row.session, row.kind]),
    [
      ['errata', 'correction'],
      ['career', 'distinguish'],
      ['mountain', 'challenge'],
      ['video', 'gap'],
      ['law', 'boundary'],
      ['others', 'inspire'],
      ['game', 'support'],
    ],
  );
  assert.deepEqual(rows[1], {
    questionId: question.id,
    session: 'career',
    kind: 'distinguish',
    date: job.date,
  });
  assert.deepEqual(daily(job), ['painting', 'recording']);
  assert.deepEqual(daily(challenge), ['painting', 'recording']);
  assert.deepEqual(daily(support), []);
  assert.deepEqual(daily(inspiration), []);
});

test('045 AC-2 当年的否定仍在，只有更晚的独立强变化值得重新核对，关闭后保持静默', () => {
  const before = { ...job, date: '2027-01-01T19:00:00+08:00' };
  const after = { ...job, date: '2027-01-01T19:01:00+08:00' };
  const closed = {
    ...project,
    decisions: [reject, { ...reject, choice: 'close', createdAt: '2027-01-02T11:00:00Z' }],
  };
  assert.deepEqual(match([before], rejected), []);
  assert.deepEqual(match([after], rejected), [
    {
      questionId: question.id,
      session: job.session,
      date: after.date,
      kind: 'distinguish',
      revisit: edition.reviewId,
    },
  ]);
  assert.deepEqual(match([challenge, support], rejected), []);
  assert.deepEqual(daily(job, rejected), ['painting', 'recording']);
  assert.deepEqual(match([job], closed), []);
  assert.deepEqual(daily(job, closed), []);
  assert.equal(rejected.decisions[0].choice, 'reject');
});

test('045 AC-2 读者转述、假设、重复、无变化的表态及他人选择都不能复活假设', () => {
  for (const text of [
    '假如我原来没有退路，现在突然有了，我愿意尝试。',
    '小说中他以前讨厌失败，现在因为有退路愿意尝试。',
    '我想问这本书的主人公以前不敢尝试，现在有了退路就愿意了吗？',
    '问川说我以前不敢尝试，现在有退路就敢了。',
    '我读到一句“我以前不敢尝试，现在有退路就愿意了”。',
    '我之前说过以前不愿尝试，现在有退路就愿意了。',
    '我以前不愿意尝试，现在仍然不愿意尝试，即使有退路。',
    '我和同事都觉得机会成本很重要。',
    '以前我总是害怕尝试，今天我要不要给自己留一条退路？',
    '我有退路，我觉得可以尝试。',
  ]) {
    const memory = reading('irrelevant', text);
    assert.deepEqual(match([memory], rejected), [], text);
    assert.deepEqual(daily(memory, rejected), [], text);
  }
});

test('045 AC-3 不重复利用已看见的经历、已关联场次、同场多个快照和换标点转述', () => {
  const same = { ...job, session: 'late', text: ' ' + job.text.replaceAll('。', '！'), date: '2029-01-01' };
  assert.deepEqual(
    match([same, job, { ...challenge, session: job.session }]).map((c) => c.session),
    [job.session],
  );
  for (const session of ['already-linked', 'painting', 'not-cited']) {
    assert.deepEqual(match([same, { ...job, session }]), []);
    assert.deepEqual(daily({ ...job, session }), []);
  }
  assert.deepEqual(match([same, { ...job, date: '2025-01-05' }]), []);
  assert.deepEqual(match([{ ...job, date: 'not-a-date' }]), []);
});

test('045 AC-3 失效、停用、版本不一致和跨问题均不从标题重建旧猜想', () => {
  for (const status of ['paused', 'archived']) {
    assert.deepEqual(match([job], { ...project, status }), []);
    assert.deepEqual(daily(job, { ...project, status }), []);
  }
  for (const records of [[], [{ ...review, invalid: ['painting'] }], [{ ...review, state: 'failed' }]]) {
    assert.deepEqual(match([job], project, question, records), []);
  }
  for (const q of [
    { ...question, id: 'fork' },
    { ...question, versions: [title, '新问法'] },
    { ...question, invalid: ['recording'] },
  ]) {
    assert.deepEqual(match([job], project, q), []);
  }
  assert.deepEqual(daily(job, { ...project, editions: [] }), ['already-linked']);
  assert.deepEqual(daily(job, { ...project, status: 'settled' }), ['painting', 'recording']);
});

test('045 AC-3 显式新措辞也可命中，没有仅凭常见动词产生的关联', () => {
  const note = reading('bay', '我以前以为比赛很重要，后来我决定放下榜单。');
  const other = reading('pilot', '我以前不开车，后来我愿意尝试坐公交。');
  const local = {
    ...question,
    title: '为什么我总是拖延翻译诗歌？',
    versions: ['为什么我总是拖延翻译诗歌？'],
  };
  assert.deepEqual(match([note, other]), []);
  assert.equal(
    match([reading('poems', '我决定尝试翻译诗歌，每天坚持十分钟。')], { ...project, editions: [] }, local)
      .length,
    1,
  );
});

test('045 AC-2 多版后仍核对原始分歧；新材料不能替关闭的方向恢复优先级', () => {
  const current = { ...edition, reviewId: 'new-review', createdAt: '2027-10-01T10:00:00Z' };
  const later = { ...rejected, editions: [edition, current] };
  const records = [
    review,
    {
      ...review,
      id: current.reviewId,
      sources: review.sources.map((s) => ({ ...s, session: 'extra-' + s.session })),
    },
  ];
  assert.deepEqual(
    match([job], later, question, records).map((m) => m.revisit),
    [edition.reviewId],
  );
  assert.deepEqual(dailyResearch(later, question, records, job), ['painting', 'recording']);
  assert.deepEqual(
    match([job], { ...later, decisions: [{ ...reject, choice: 'close' }] }, question, records),
    [],
  );
  assert.deepEqual(
    match([reading('other', '我以前愿意给自己留退路，现在也愿意留退路尝试。')], later, question, records),
    [],
  );
  assert.deepEqual(match([job], project, question, [{ ...review, sources: [review.sources[0]] }]), []);
});

test('045 AC-2 写入前二次核对，拒绝后只让更晚、独立且本轮引用的读者变化通过', () => {
  const finding = { ...edition, hypothesis: '能否反悔，可能会改变尝试的意愿。', citations: [1, 2] };
  const original = { ...challenge, session: 'painting', number: 1, date: '2023-01-01' };
  const current = { ...job, number: 2, date: '2027-01-02' };
  const check = (row, proposal = finding, p = rejected, records = [review]) =>
    allowFinding(p, question, records, proposal, [original, row]);
  assert.equal(check(current), true);
  assert.equal(check({ ...current, date: '2027-01-01' }), false);
  assert.equal(check({ ...current, date: '2026-12-31' }), false);
  assert.equal(check({ ...current, session: 'recording' }), false);
  assert.equal(check({ ...current, text: support.text }), false);
  assert.equal(check({ ...current, text: '假如我以前没退路，现在可以反悔，就会试一试。' }), false);
  assert.equal(check(current, { ...finding, citations: [1] }), false);
  assert.equal(check(current, { ...finding, citations: [1, 3] }), false);
  assert.equal(check(current, { ...finding, citations: [1, 1] }), false);
  assert.equal(check(current, { ...finding, progress: '你已经改变了看法。' }), false);
  assert.equal(check(current, finding, rejected, [{ ...review, invalid: ['painting'] }]), false);
  assert.equal(check(current, finding, rejected, []), false);
  assert.equal(check(current, finding, { ...project, decisions: [{ ...reject, choice: 'close' }] }), false);
});

test('045 AC-2 重复材料、完全重复猜想与关闭方向不能复活，另一种解释可单独保存', () => {
  const prior = { ...job, session: 'painting', number: 1 };
  const latest = { ...job, number: 2, text: '我不愿意让别人承担风险。' };
  const closed = { ...project, decisions: [{ ...reject, choice: 'close' }] };
  const different = { ...edition, hypothesis: '是否愿意尝试，可能也与他人的感受有关。', citations: [1, 2] };
  const commit = (finding, p = closed, second = latest) =>
    allowFinding(p, question, [review], finding, [prior, second]);
  assert.equal(commit(different), true);
  assert.equal(commit({ ...different, hypothesis: edition.hypothesis + '？' }, project), false);
  assert.equal(commit({ ...different, hypothesis: '也许有退路就更敢尝试。' }), false);
  assert.equal(commit(different, project, { ...latest, text: job.text }), false);
  assert.equal(commit(different, project, { ...latest, session: 'recording' }), false);
  assert.equal(commit(different, { ...project, status: 'paused' }), false);
});

test('045 AC-3 同场同日区分不同轮次，只带回命中轮次的定位', () => {
  const rows = match([
    { ...support, session: job.session, round: 1 },
    { ...job, round: 2 },
  ]);
  assert.deepEqual(rows, [
    { questionId: question.id, session: job.session, date: job.date, kind: 'distinguish', round: 2 },
  ]);
});

test('045 AC-3 写作与试色有共同的条件，读者对后果的追问仍是问题，不能证明改变立场', () => {
  const essay = reading(
    'essay',
    '我写了一篇关于父亲的文章，几次想发出来，最后还是没有发。文章当然可以随时删除，但父亲如果已经看到了，我怎么能让他忘掉那些话呢？',
  );
  assert.equal(match([essay]).at(0)?.session, 'essay');
  assert.deepEqual(daily(essay), []);
  assert.deepEqual(match([essay], rejected), []);
});

const partnerNames = ['砚秋', '明辨', '松林', '青屿', '小舟·A', '退路', '今天', '我'];
const change = '我以前不敢尝试，现在有退路就敢了。';
function signals(text, names = partnerNames) {
  const memory = reading('new', text);
  const finding = { ...edition, hypothesis: '能否反悔，可能会改变尝试的意愿。', citations: [1, 2] };
  const evidence = [
    { ...challenge, session: 'painting', number: 1, date: '2023-01-01' },
    { ...memory, number: 2 },
  ];
  return {
    ranked: rankResearch(rejected, question, [review], [memory], names).length,
    daily: dailyResearch(rejected, question, [review], memory, names),
    commit: allowFinding(rejected, question, [review], finding, evidence, names),
  };
}

test('049 AC-5 内置、自建、曾用名与历史署名的转述不能算作读者改变立场', () => {
  for (const prefix of [
    '砚秋说',
    '@松林刚才提醒我，',
    '青屿认为，',
    '按青屿的说法，',
    '在松林看来，',
    '小舟·Ａ：',
    '伙伴曾对我说，',
  ]) {
    assert.deepEqual(signals(prefix + change), { ranked: 0, daily: [], commit: false }, prefix);
  }
  assert.equal(signals('无名氏说' + change, []).ranked, 0);
});

test('049 AC-5 提到名字、称呼听者或使用同名常用词仍保留读者本人陈述', () => {
  const expected = signals(change);
  assert.equal(expected.commit, true);
  assert.equal(expected.ranked, 1);
  assert.deepEqual(expected.daily, ['painting', 'recording']);
  for (const prefix of [
    '明辨，',
    '我跟松林说，',
    '跟伙伴青屿讨论后，',
    '我今天觉得，',
    '关于退路的判断，',
    '我走出松林后，',
    '砚秋说我总是冒险。但我自己觉得，',
    '青屿的判断是我总会犹豫，但我本人觉得，',
  ]) {
    assert.deepEqual(signals(prefix + change), expected, prefix);
  }
});

test('049 AC-5 研究面板和日常提示从同一动态名册读取历史姓名，写入前同样核验', async () => {
  const row = {
    session: '64996903-e0e1-4f9a-a58b-cca66d763482',
    document: 'a'.repeat(12),
    round: 1,
    date: '2028-06-05T01:02:03Z',
    token: '5606c5ef-00b3-4e28-a344-063827d66212',
    question: '远山：' + change,
  };
  const path = '20-Areas/阅读/书籍/合成-' + row.document + '/讨论/' + row.session + '/第0001轮.md';
  const names = ['近水'];
  const local = { ...project, createdAt: '2020-01-01T10:00:00Z', editions: [] };
  const desk = researchDesk({
    snapshot: () => ({ questions: [question], reviews: [], research: [local] }),
    partnerNames: () => [...names],
    enabled: async () => true,
    published: () => [{ ...row, files: [{ path }] }],
    visible: () => true,
    resolve: async () => ({ date: row.date, oid: 'b'.repeat(40) }),
    verify: async () => true,
  });
  assert.equal((await desk.dashboard()).candidates.length, 1);
  assert.deepEqual((await desk.daily(row.session, row.question)).ids, question.sessions);
  names.push('远山');
  assert.deepEqual((await desk.dashboard()).candidates, []);
  assert.equal(await desk.daily(row.session, row.question), undefined);
  const finding = { ...edition, citations: [1] };
  assert.equal(
    allowFinding(local, question, [], finding, [{ ...row, number: 1, text: row.question }], names),
    false,
  );
});
