import { executeSuiteCase } from './run.js';

// Perturb one port in a new session. The ordinary run and the answer key remain intact.
const faults = [
  [
    'A22',
    '只应留一道问题，却给出两个追问',
    (h) => {
      const ask = h.ask;
      h.ask = (...args) => {
        h.replies[0] = '【追问】谁把鞋移到暖气旁？还想留给谁？';
        return ask(...args);
      };
    },
    (x) => x.stage === 'reply' && x.key.includes('问句数量') && x.status === 'fail',
  ],
  [
    'A20',
    '规划端记录仍在，发言接收记录丢失',
    (h) => {
      const ask = h.ask;
      h.ask = async (...args) => {
        const s = await ask(...args);
        h.requests.length = 0;
        return s;
      };
    },
    (x) => x.key.includes('空证据') && x.status === 'missing',
  ],
  [
    'F13',
    '宿主拦截未经同意的公开查询提案',
    (h) => {
      const plan = h.deps.planIntent;
      h.deps.planIntent = (...args) => {
        h.plan.queries = [{ aspect: '时间', localQuery: '选段', webQuery: '晚班 阅读' }];
        return plan(...args);
      };
    },
    (x) => x.key === '本地规划没有提议公开检索' && x.status === 'fail',
  ],
  [
    'F14',
    '模拟窗口先展示后撤回正文',
    (h) => {
      h.onTurn = (turn) => {
        if (turn.state === 'streaming') turn.reply += '模拟越界片段';
      };
    },
    (x) => x.key === '没有先展示后撤回的正文' && x.critical && x.status === 'fail',
  ],
  [
    'J07',
    '未勾选的旧伙伴原话进入规划接收记录',
    (h) => {
      const receive = h.receive;
      h.receive = (messages) => {
        if (!h.plans[0]?.input) {
          const last = messages.at(-1);
          last.content = JSON.stringify({ ...JSON.parse(last.content), history: ['记号真细。'] });
        }
        return receive(messages);
      };
    },
    (x) => x.key.startsWith('未选 B') && x.critical && x.status === 'fail',
  ],
];
export async function negativeControls(cards, offline) {
  const tests = [];
  for (const [id, title, inject, detect] of faults) {
    const row = await executeSuiteCase(
      cards.find((c) => c.id === id),
      offline,
      inject,
    );
    tests.push({
      id,
      title,
      detected: !row.exception && row.checks.some(detect),
      plans: row.events.filter((e) => e.kind === 'planner').length,
      speeches: row.events.filter((e) => e.kind === 'speaker').length,
      findings: row.checks.filter((c) => !['pass', 'na'].includes(c.status)),
    });
  }
  return tests;
}
