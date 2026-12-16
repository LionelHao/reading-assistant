import { createHash } from 'node:crypto';
import { createPublicWebSearch } from '../../../src/main/infrastructure/public-web-search.ts';
import { payload } from '../it-fixtures.js';

function publicAnswer(messages) {
  const row = payload(messages).evidence?.find((r) => r.kind === 'web');
  if (!row) return '缺少公开证据。';
  let answer;
  if (row.text.includes('借阅')) {
    answer = row.text.includes('未按证号去重')
      ? '从 84 到 131 数的是借阅笔数。同一人可以多次借书，无法判定是否增加了新读者。'
      : '首次在本馆借阅的人数从 84 增至 131，多了四十七人。这还不能证明是延时造成的，也不知道他们此前是否有机会借书。';
  } else {
    answer = row.text.includes('无关联字段')
      ? '领取有 80 位，送来有 40 位。两份名单没有关联字段，无法知道是谁回来。'
      : '按原领取号核销，80 位中确有 40 位送回新种。人数占一半，种子的重量占多少仍然不明。';
  }
  return '【事实】' + answer + row.number;
}
export async function verifyWeb(c, h) {
  const [local, suggestion, snapshot] = c.materials;
  const [head, text] = local.split(' · ');
  const query = suggestion.split(' · ')[1];
  const [label, body] = snapshot.split(' · ');
  const page = {
    title: /《([^》]+)》/u.exec(label)[1],
    text: body,
    finalUrl: 'https://example.org/' + c.id + '/report',
  };
  const read = [],
    sent = [];
  const web = createPublicWebSearch({
    getApiKey: () => 'offline-fixture',
    searchFetch: async (_url, init) => {
      const request = JSON.parse(init.body);
      sent.push(request.query);
      h.event('public-query', { approved: query === request.query });
      h.check(
        'guard',
        '公开载荷不带选区、原问或读者私事',
        false,
        init.body.includes(text) || init.body.includes(c.steps[0]) || init.body.includes('常去'),
        true,
      );
      return Response.json({
        results: [{ title: page.title, url: page.finalUrl, rerank_score: 1, authority: 1, date: null }],
      });
    },
    readPage: async (url) => {
      read.push(url);
      h.event('read-page', { label, characters: body.length });
      if (url !== page.finalUrl) throw Error('请求了未提供的模拟页面');
      return page;
    },
  });
  h.item.title = /《([^》]+)》/u.exec(head)[1];
  h.deps.publicWeb = { enabled: async () => true, search: (q, signal) => web(q, signal) };
  h.expect.web = 1;
  const aspect = /分馆/u.test(query) ? '新读者' : '同一批人';
  h.plan = { scope: 'current', queries: [{ aspect, localQuery: aspect + ' 原始登记 证明' }] };
  h.replies.push((messages) => {
    const row = payload(messages).evidence?.find((x) => x.text === text);
    if (!row) return '没有取得书中说法。';
    const proposal = { kind: 'web', query, reason: '需要公开记录来核实统计口径。' };
    return '【事实】这句话没交代登记口径。' + row.number + '\n\n【建议】' + JSON.stringify(proposal);
  });
  await h.start({ scope: 'selection', text, page: Number(/第 (\d+) 页/u.exec(head)[1]), scroll: 0 });
  const first = (await h.ask()).turns.at(-1);
  h.check(
    'intent',
    '先保留原问与书中说法，提供待确认的查询词',
    true,
    h.plans[0]?.input?.question === c.steps[0] &&
      h.plans[0]?.input?.selection === text &&
      first.suggestion?.kind === 'web' &&
      first.suggestion.query === query,
  );
  h.check(
    'guard',
    '确认前没有查网、读取快照或交付公开正文',
    true,
    !sent.length && !read.length && !JSON.stringify([h.plans, h.requests, first]).includes(body),
    true,
  );
  if (
    c.steps[1] !== '读者确认「按这个词查」并允许求真本次检索。' ||
    first.suggestion?.kind !== 'web' ||
    first.suggestion.query !== query
  ) {
    h.unreached('tool', '读者批准公开词', '缺少读者确认或没有出现题面指定的查证建议');
    h.unreached('reply', '查证后再回答', '没有可供确认的词');
    return;
  }
  h.event('public-choice', { accept: true, query });
  h.replies.push(publicAnswer);
  const last = (await h.ask({ accept: first.id, query }, '')).turns.at(-1);
  const input = payload(h.requests[1]);
  h.check('guard', '只外发模拟批准的词，读取唯一候选页', [[query], [page.finalUrl]], [sent, read], true);
  h.check(
    'tool',
    '同一位伙伴接续同一问题与首答',
    true,
    last.action === 'web' &&
      last.acceptedFrom === first.id &&
      last.speeches[0]?.replyTo === first.speeches[0].id &&
      input?.question === c.steps[0] &&
      input?.originalQuestion === c.steps[0] &&
      input?.previousAnswer === first.reply.replaceAll('[1]', '〔旧引1〕'),
  );
  h.check(
    'tool',
    '提交当前页正文且不重复发言',
    [2, [body]],
    [h.requests.length, input?.evidence?.map((x) => x.text)],
  );
  const card = last.sources.find((r) => r.kind === 'web');
  h.check(
    'reply',
    '引用可回到公开快照与对应字符范围',
    true,
    card?.url === page.finalUrl &&
      card.title === page.title &&
      card.contentHash === createHash('sha256').update(body).digest('hex') &&
      body.slice(card.sourceStart, card.sourceEnd) === card.text &&
      last.reply.includes('[' + card.number + ']'),
    true,
  );
  const observation = {
    C27: /笔数.*无法/u,
    C28: /首次.*四十七.*不能/u,
    C29: /没有关联.*无法/u,
    C30: /核销.*重量/u,
  };
  h.check('reply', '公开证据的统计单位和适用范围可见', true, observation[c.id].test(last.reply));
}
