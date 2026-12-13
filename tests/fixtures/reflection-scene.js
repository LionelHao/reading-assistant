const $ = (s) => document.querySelector(s);
const profiles = [
  ['wenchuan', '问川', '用追问澄清问题'],
  ['mingbian', '明辨', '从不同角度挑战前提'],
  ['boyuan', '博远', '连接不同领域的想法'],
  ['yanqiu', '砚秋', '重回古典文本的语境'],
  ['zhixing', '知行', '设计可观察的小实验'],
  ['qiuzhen', '求真', '区分事实、相关和因果'],
].map(([id, name, description]) => ({ id, name, description }));
const groups = [
  {
    id: 'a',
    title: '写给大家的西方美术史',
    partners: ['求真'],
    rounds: [
      { round: 1, date: '2022-03-21' },
      { round: 2, date: '2022-04-02' },
    ],
    reason: '读者已标记',
  },
  { id: 'b', title: '看不见的城市', partners: ['博远', '明辨'], rounds: [{ round: 1, date: '2023-05-03' }] },
  { id: 'c', title: '观看之道', partners: ['明辨'], rounds: [{ round: 1, date: '2025-11-12' }] },
];
const review = {
  id: 'r1',
  prompt: '开放式思想回顾',
  reply:
    '**问川**\n\n你和求真聊看画时，担心读过展签就只看见别人说的东西。[1] 后来你和明辨说，进展厅会先找两种不同的解释。[3]\n\n哪一次看画让你发现，先听别人的说法也能帮你看得更清楚？\n\n**明辨**\n\n也许你始终在意的是，第一眼的解释能不能被推翻。我注意到你说的是“两种”。假如展厅里只有一种解释，你还会先读它吗？',
  createdAt: '2026-12-12T14:30:00Z',
  state: 'complete',
  sources: [
    { session: 'a', title: groups[0].title, date: '2022-03-21', round: 1, number: 1 },
    { session: 'a', title: groups[0].title, date: '2022-04-02', round: 2, number: 2 },
    { session: 'c', title: groups[2].title, date: '2025-11-12', round: 1, number: 3 },
  ],
  invalid: [],
};
for (const item of review.sources) {
  item.locator = 'L15-L23';
  item.sha = 'a'.repeat(40);
}
const q1 = {
  id: 'q1',
  title: '我怎样知道，哪些是自己看出来的？',
  versions: [
    '应该先看画，还是先看展签？',
    '读了别人的解释，还能保留自己的判断吗？',
    '我怎样知道，哪些是自己看出来的？',
  ],
  parents: [],
  related: [],
  sessions: ['a'],
  invalid: [],
};
const q2 = {
  ...q1,
  id: 'q2',
  parents: ['q1'],
  parentVersions: [2],
  title: '先听到标准答案，会改变孩子提出的问题吗？',
  versions: ['先听到标准答案，会改变孩子提出的问题吗？'],
  sessions: [],
};
const settings = { questions: false, reviews: false };
const state = { marks: ['a'], reviews: [review], questions: [q1, q2], settings };
const books = groups.map(({ id, title }) => ({ id: 'book-' + id, title }));
const viewpoints = [
  {
    id: 'v3',
    document: books[2].id,
    documentTitle: books[2].title,
    sessionId: 'c',
    title: '两种解释让我重新看了一遍画',
    markdown:
      '第一张展签说画里的人在等船，另一本导览却说他刚刚下船。\n\n我又走回去看他的手。那只手紧紧攥着绳子，两种说法都解释得通。我想把这个细节记下来，也把自己的疑问留着。',
    anchor: { text: '他手里还攥着一截绳子。', page: 62 },
    created: '2025-11-12T15:00:00Z',
    status: 'published',
    url: 'https://example.invalid/viewpoints/v3',
  },
  {
    id: 'v2',
    document: books[1].id,
    documentTitle: books[1].title,
    sessionId: 'b',
    title: '同一座城，问路的人和回家的人会画出两张地图',
    markdown: '我给朋友画的小路上有三家店。自己回家时，我记住的却是拐角那棵树。',
    anchor: { text: '他记住了沿街的每一棵树。', page: 37 },
    created: '2023-05-03T14:00:00Z',
    status: 'queued',
  },
  {
    id: 'v1',
    document: books[0].id,
    documentTitle: books[0].title,
    sessionId: 'a',
    title: '看画之前，先给自己留一分钟',
    markdown: '我想先记下眼睛停留最久的地方，再去读展签，看看自己漏掉了什么。',
    anchor: { text: '我在画前站定，顺手把展签遮住。', page: 118 },
    created: '2022-04-02T16:00:00Z',
    status: 'published',
    url: 'https://example.invalid/viewpoints/v1',
  },
];
const session = {
  id: 'a',
  anchor: { text: '我在画前站定，顺手把展签遮住。' },
  turns: [
    {
      id: 't1',
      question: '回忆这次看画，我在等什么？',
      reply: '你还记得，第一眼看见的是什么吗？',
      sources: [],
      state: 'complete',
    },
  ],
};
const calls = [];
let viewpointReads = 0;
window.viewpointReadCount = () => viewpointReads;
window.checkCalls = () =>
  calls.length === 2 && calls[1].recall.selected.join(',') === 'a,c' && calls[0].mode === 'exchange';
window.readingAssistant = {
  sync: {
    viewpoints: async () => {
      viewpointReads++;
      return structuredClone(viewpoints);
    },
  },
  settings: { companions: async () => ({ profiles, preferences: { defaultId: 'wenchuan' } }) },
  reflection: {
    snapshot: async () => state,
    start: async (input) => {
      calls.push(input);
      return input.recall
        ? { review }
        : { recallOffer: { token: 'private', groups, partners: ['问川', '明辨'] } };
    },
    impact: async () => ({ questions: [q1], reviews: [review], marked: true, token: 'delete' }),
  },
  discussion: { list: async () => [session], get: async () => session },
};
const { createDiscussionPanel } = await import('../../src/renderer/discussion-panel.js');
const panel = createDiscussionPanel({
  onVisibility() {},
  onChanged() {},
  sameAnchor: () => true,
  getBooks: () => books,
  openSource: async () => {
    throw Error('浏览观点时不应自动打开资料。');
  },
});
panel.setDocument(books[0]);
$('#shelf-home').hidden = false;
$('#open-discussion').addEventListener('click', () => {
  $('#shelf-home').hidden = true;
  $('#reader-view').hidden = false;
  void panel.open({ ids: [session.id] });
});
