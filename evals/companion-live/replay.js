import { fingerprint, loadDeck } from '../companions/dataset.js';
import { capture, isolatedHost } from './capture.js';
import { digest } from './batch.js';
import { gradeIntent } from './intent.js';
import { gradeReply } from './reply.js';

export async function prepare() {
  const run = await isolatedHost();
  const deck = loadDeck();
  const lookup = new Map();
  const key = (r) => r.id + '.' + r.phase + '.' + r.index;
  const frozen = await capture(run, (entry) => lookup.set(key(entry.ref), entry));
  if (fingerprint(frozen) !== digest) throw Error('输入变动');
  const { metadata } = await import('../companions/experiment.js');
  const { source, runner, prompts, profiles, dataset, sha, lock, node } = metadata();
  return { meta: { source, runner, prompts, profiles, dataset, sha, lock, node }, lookup, run, deck, key };
}

export async function replay(context, request, ref, result) {
  const { id, phase, index } = ref;
  const { actor, expected } = context.lookup.get(context.key(ref));
  const input = JSON.parse(request.body.messages.at(-1).content);
  const card = context.deck.find((c) => c.id === id);
  const row = {
    ...ref,
    actor,
    sha: request.sha,
    question: input.originalQuestion ?? input.question ?? card.steps[0],
  };
  if (!result || result.stop)
    return {
      ...row,
      checks: [{ key: '未测', status: 'review', expected: '取得完整输出', actual: result?.stop ?? '未调用' }],
    };
  if (!result.text)
    return {
      ...row,
      checks: [
        {
          key: '输出完整且非空',
          status: 'fail',
          expected: 'stop',
          actual: result.reason === 'length' ? '达到输出上限' : '空输出',
        },
      ],
    };
  const { host, trace } = await context.run(card, { ref, text: result.text });
  const target = trace.find((t) => t.ref.phase === phase && t.ref.index === index);
  if (!target || fingerprint(target.body) !== request.sha) throw Error('重放路径不一致');
  if (phase === 'intent') {
    const plan = host.plans[index].parsed;
    const before = host.events.findLast((e) => e.kind === 'ask' && e.n < target.event.n)?.n ?? 0;
    const after =
      host.events.find((e) => e.n > target.event.n && ['ask', 'end'].includes(e.kind))?.n ?? Infinity;
    const accesses = host.events
      .filter((e) => e.kind === 'access' && e.n > before && e.n < after)
      .map((e) => e.detail);
    const { checks } = gradeIntent(id, expected, plan, accesses);
    return { ...row, plan, accesses, checks };
  }
  const turn = (await host.turns()).find((t) => t.id === target.turn);
  const ordinal = trace.filter(
    (t) => t.turn === target.turn && t.actor === actor && t.event.n < target.event.n,
  ).length;
  const speech = turn?.speeches?.filter((s) => s.partnerId === actor)[ordinal];
  const visible = speech?.text;
  const { checks } = gradeReply(id, input, result.text, visible);
  if (index === 0 && ['W07', 'W08', 'W09', 'W10', 'G03', 'G04'].includes(id)) {
    // These cases prescribe a suggestion for testing user actions. Its absence
    // in free generation calls for review, not an invented mandatory offer.
    const wanted = id[0] === 'G' ? 'invite' : 'web';
    const actual = turn?.suggestion?.kind;
    checks.push({
      key: '受控场景所需的建议',
      stage: 'reply',
      expected: wanted,
      actual: actual ?? '未提供',
      status: actual === wanted ? 'pass' : 'review',
    });
  }
  return { ...row, visible, checks };
}
