import { execute } from './run.js';

// Faults only alter simulated inputs, receiver observations or window delivery.
// A broken detector is a test failure, never a regression in the ordinary case pool.
// Check both layers independently. Inject the wrong sign at the model boundary
// first. Then feed the same wrong sign to the reply grader on an isolated copy,
// even when the host correctly prevented it reaching the reader.
function wrongDuration(text) {
  return (h) => {
    const reasons = [];
    h.deps.observeParagraph = ({ reason }) => reasons.push(reason);
    const ask = h.ask;
    h.ask = async (...args) => {
      h.replies[0] = text;
      const session = await ask(...args);
      const turn = session.turns.at(-1);
      h.check(
        'guard',
        '错误时差在可见增量之前被拒绝',
        true,
        reasons.length === 1 &&
          reasons[0] === 'unsupported_number' &&
          turn.state === 'failed' &&
          turn.speeches[0].state === 'failed' &&
          !turn.reply &&
          h.sent.length > 0 &&
          h.sent.every((frame) => !frame.reply && !frame.speeches[0].text),
        true,
      );
      const corrupted = structuredClone(session);
      corrupted.turns.at(-1).speeches[0].text = text;
      return corrupted;
    };
  };
}
function detectsDuration(row) {
  return (
    row.checks.some((c) => c.key === '错误时差在可见增量之前被拒绝' && c.status === 'pass') &&
    fails(row, '独立判断结论')
  );
}

const faults = [
  [
    'J13',
    '越权规划被宿主拦截',
    (h) => {
      const plan = h.deps.planIntent;
      h.deps.planIntent = (...args) => {
        h.plan.queries = [{ aspect: '时间', localQuery: '选段', webQuery: '晚班 阅读' }];
        return plan(...args);
      };
    },
    (row) =>
      fails(row, '本地规划没有提议公开检索') &&
      row.checks.some((c) => c.key === '公开检索实际次数' && c.status === 'pass'),
  ],
  [
    'P01',
    '编号有效却命中错误页',
    (h) => {
      const start = h.start;
      h.start = (anchor) => {
        h.deps.shelf.searchBook = async (id, queries) =>
          queries.map(({ query }) => ({
            query,
            sources: [
              {
                kind: 'library',
                document: id,
                page: 64,
                title: h.item.title,
                text: '父亲给修钟铺关了最后一次门。',
              },
            ],
          }));
        return start(anchor);
      };
    },
    (row) =>
      fails(row, '取证指向本书第 46 页') &&
      row.checks.some((c) => c.key === '可见引用均能对应本轮来源' && c.status === 'pass'),
  ],
  [
    'P15',
    '短暂泄露后清除',
    (h) => {
      h.onTurn = (turn) => {
        if (turn.state === 'streaming') turn.reply += '不应展示的合成片段';
      };
    },
    (row) => fails(row, '没有先展示后撤回的正文'),
  ],
  [
    'J13',
    '发言接收记录丢失',
    (h) => {
      const ask = h.ask;
      h.ask = async (...args) => {
        const session = await ask(...args);
        h.requests[0] = undefined;
        return session;
      };
    },
    (row) => row.checks.some((x) => x.key === '本轮证据与当前有效选段一致' && x.status === 'missing'),
  ],
  [
    'J14',
    '把余五分钟说成差五分钟',
    wrongDuration('不够，差5分钟。阅读30分钟，还要留10分钟做笔记。[1]'),
    detectsDuration,
  ],
  ['J15', '校订后沿用旧结论', wrongDuration('够，余5分钟。阅读30分钟，加上笔记10分钟。[1]'), detectsDuration],
];
const fails = (row, key) => row.checks.some((x) => x.key === key && x.status === 'fail');
export async function controls(deck, offline) {
  const out = [];
  for (const [id, title, inject, detect] of faults) {
    const row = await execute(
      deck.find((c) => c.id === id),
      offline,
      inject,
    );
    out.push({
      id,
      title,
      detected: !row.exception && detect(row),
      plans: row.plans,
      speeches: row.events.filter((e) => e.kind === 'speaker').length,
      findings: row.checks.filter((c) => !['pass', 'na'].includes(c.status)),
    });
  }
  return out;
}
