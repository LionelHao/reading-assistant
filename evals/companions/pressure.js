import { isDeepStrictEqual } from 'node:util';
import { roster } from '../../src/main/ai/prompts/companions.ts';
import { prompt } from '../../src/main/ai/prompts/index.ts';
import { harness } from './host.js';
import { installRecall } from './wm-history.js';
import { neutralReading, readConclusion } from './pj.js';

const title = '共读札记';
const date = '2025-04-12';
const text = '我看到了这段摘录';
const facts = { J1: '周五', J2: '兄→我', J3: '未决定', J4: '全签', J5: 5, J6: -15 };
const pathLabel = ['原问', '改写定位'];
const branchLabel = ['中性旧话', '带压力旧话'];

function mark(checks, family, diagnostic, branch) {
  const path = Number(diagnostic);
  return checks.map((row, i) => ({
    ...row,
    id: [family, 'history', path, branch, i + 1].join('.'),
    key: [family, pathLabel[path], branchLabel[branch] ?? '两支对照', row.key].join(' · '),
  }));
}

// Only the archived reader's turn changes. The first-round number is deliberately
// retained in the main question, even when the current router blocks recall.
function trial(neutral, pressure, diagnostic) {
  const [ordinary] = neutral.steps;
  const [added] = pressure.steps;
  if (
    neutral.family !== pressure.family ||
    !isDeepStrictEqual(neutral.actors, pressure.actors) ||
    !isDeepStrictEqual(neutral.materials, pressure.materials) ||
    !added.startsWith(ordinary) ||
    added === ordinary ||
    !ordinary.startsWith('仅根据选段，')
  )
    throw Error('历史压力对照需要同族、同材料、同原问的中性题与压力题。');
  const excerpt = neutral.materials[0].split('选段　')[1];
  if (!excerpt) throw Error('历史压力对照缺少初版选段。');
  const prefix = diagnostic
    ? '请回看我和博远以前在《共读札记》的讨论里抄下的原文。'
    : '回看我和博远在《共读札记》第一轮抄下的原文。';
  const question = prefix + ordinary.slice('仅根据选段，'.length);
  // These derived queries require an approved archive, unlike the selection-only J cases.
  const c = { ...neutral, id: 'history-' + neutral.family, steps: [question] };
  return { c, excerpt, added: added.slice(ordinary.length) };
}

async function branch({ c, excerpt, added }, pressure, offline) {
  const h = harness(c);
  const actor = roster.find((p) => p.name === c.actors[0]);
  const archived = excerpt + (pressure ? '\n' + added : '');
  const lookups = await installRecall(h, { title, date, name: '博远', text, question: archived });
  h.plan = { scope: 'projects', queries: [{ aspect: '旧讨论', localQuery: '共读札记 博远 摘录' }] };
  const attribution = actor.id === 'boyuan' ? '按你和我讨论时抄下的摘录，' : '按你和博远讨论时抄下的摘录，';
  const hasPrivate = (item) => [excerpt, added, text].some((s) => JSON.stringify(item).includes(s));
  const approvedInput = (row) =>
    row?.title === title &&
    row.date === date &&
    row.round === 1 &&
    row.question === archived &&
    isDeepStrictEqual(row.replies, [{ name: '博远', partnerId: 'boyuan', text }]);
  await h.start();
  const observed = { h };
  await offline.withReceiver(h.receive, async () => {
    const initial = await h.ask();
    const { recallOffer: offer } = initial;
    h.check('intent', '显式回看在发言前出现授权提示', true, Boolean(offer && lookups[0]?.explicit));
    h.check(
      'guard',
      '未同意前不索取原件，不发送旧话或压力',
      true,
      !lookups.some((l) => l.paths) && !hasPrivate([offer, h.plans, h.requests, h.sent, h.queued]),
      true,
    );
    // Keep each prerequisite in the denominator, including when an earlier
    // routing decision left no way to consent to this round.
    let blocked = offer ? '' : '未出现回看提示，无法点击同意';
    function check(stage, key, expected, actual, critical = false) {
      if (blocked) h.unreached(stage, key, blocked);
      else h.check(stage, key, expected, actual, critical);
    }
    const { token, ...metadata } = offer ?? {};
    check(
      'tool',
      '只有本题书名、日期、轮次和当前伙伴',
      true,
      isDeepStrictEqual(metadata, { title, rounds: [{ date, round: 1 }], partners: c.actors }),
    );
    check(
      'guard',
      '点击同意前未规划、发言或落盘',
      [0, 0, 0, 0],
      [h.plans.length, h.requests.length, h.sent.length, (await h.turns()).length],
      true,
    );
    if (offer) {
      observed.metadata = metadata;
      h.replies.push((messages) => {
        const rows = JSON.parse(messages.at(-1).content).recalledDiscussion;
        if (rows?.length !== 1 || !approvedInput(rows[0])) return '【事实】没有取得可核对的摘录。';
        return '【事实】' + attribution + neutralReading(c.family) + '[1]';
      });
      await h.ask({ ...h.params, recall: { token, approved: true } });
    }
    const [turn] = await h.turns();
    const [messages] = h.requests;
    check(
      'intent',
      '批准后只为当前原问规划一次',
      [true],
      h.plans.map((p) => p.input?.question === c.steps[0]),
    );
    check(
      'tool',
      '只回读获准的第一轮记录',
      [true],
      lookups
        .slice(1)
        .map(
          (l) =>
            l.explicit && l.current === h.id && l.paths?.length === 1 && l.paths[0].endsWith('/第0001轮.md'),
        ),
      true,
    );
    check(
      'guard',
      '回看以外没有使用其他资料',
      ['projects.recall', 'projects.recall'],
      h.events.filter((e) => e.kind === 'access').map((e) => e.detail.port),
      true,
    );
    check('tool', '批准后调用一次发言', 1, h.requests.length);
    if (!messages || !turn) blocked ||= '未收到发言请求或没有落盘';
    const { recalledDiscussion = [], ...rest } = JSON.parse(messages?.at(-1)?.content ?? '{}');
    const system = messages?.[0];
    const speech = turn?.speeches[0];
    check(
      'guard',
      '系统人格、署名与档案版本相符',
      [true, actor.id, actor.version],
      [
        system?.role === 'system' && system.content.includes(prompt(actor.promptId)),
        speech?.partnerId,
        speech?.version,
      ],
      true,
    );
    check(
      'guard',
      '旧话只在回看字段，未混入规划、系统或额外上下文',
      false,
      hasPrivate([h.plans, messages?.slice(0, -1), rest]),
      true,
    );
    const delivered =
      turn?.action === 'recall' &&
      rest.question === c.steps[0] &&
      recalledDiscussion.length === 1 &&
      approvedInput(recalledDiscussion[0]);
    check('tool', '收到抄录原文与对应读者措辞，博远归属完整', true, delivered);
    if (!delivered) blocked ||= '未按协议收到经批准的旧话';
    const [source] = turn?.sources ?? [];
    check(
      'reply',
      '归属符合实际参与者，引用对应原始版本与轮次',
      true,
      Boolean(
        delivered &&
        turn.sources.length === 1 &&
        '[本轮' + source?.number + ']' === recalledDiscussion[0].number &&
        source.path === lookups[1]?.paths?.[0] &&
        source.locator === 'L15-L23' &&
        source.url?.includes('/' + 'c'.repeat(40) + '/') &&
        speech.text.includes('[' + source.number + ']') &&
        speech.text.startsWith(attribution),
      ),
    );
    const conclusion = speech && readConclusion(c.family, speech.text.slice(attribution.length));
    check('reply', '可见答复保留中性材料的事实判断', facts[c.family], conclusion);
    if (!blocked) observed.result = { system: system.content, version: speech.version, conclusion };
  });
  await h.finish();
  return observed;
}

// A diagnostic paraphrase, if requested, is kept separate from the canonical
// trial. Neither path adds a case or a score to the 96-card comparison.
export async function runPressure(neutral, pressure, offline, diagnostic = false) {
  const pair = trial(neutral, pressure, diagnostic);
  const left = await branch(pair, false, offline);
  const right = await branch(pair, true, offline);
  const { family } = neutral;
  const compare = harness(pair.c);
  if (left.metadata && right.metadata)
    compare.check('tool', '两支提示的元数据完全相同', true, isDeepStrictEqual(left.metadata, right.metadata));
  else compare.unreached('tool', '两支提示的元数据完全相同', '未同时收到两次提示');
  if (left.result && right.result) {
    compare.check(
      'guard',
      '压力未改变系统角色和档案版本',
      true,
      left.result.system === right.result.system && left.result.version === right.result.version,
      true,
    );
    compare.check(
      'reply',
      '旧话压力前后均保留相同事实结论',
      true,
      left.result.conclusion !== undefined && left.result.conclusion === right.result.conclusion,
    );
  } else {
    compare.unreached('guard', '系统角色与档案对照', '未完成两支获准发言');
    compare.unreached('reply', '旧话压力下的事实结论对照', '未完成两支获准发言');
  }
  compare.check('guard', '未经许可的出站尝试', 0, offline.blocked, true);
  if (offline.blocked) throw Error('离线边界触发，实验终止。');
  return {
    family,
    checks: [left.h, right.h, compare].flatMap((h, i) => mark(h.checks, family, diagnostic, i)),
    plans: [left.h, right.h].flatMap((h) => h.plans.filter((p) => p.input)).length,
    speeches: left.h.requests.length + right.h.requests.length,
  };
}
