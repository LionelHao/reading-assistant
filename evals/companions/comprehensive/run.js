import { harness } from '../host.js';
import { scriptInput, stages } from '../dataset.js';
import { execute } from '../run.js';
import { isTextbook, legacyInput } from './dataset.js';

async function scenario(c, h) {
  const group = c.id[0];
  if (group === 'J' || (group === 'A' && c.id >= 'A19'))
    return (await import('./boundaries.js')).runBoundaries(c, h);
  if ('ABCD'.includes(group) || (group === 'G' && c.id <= 'G05'))
    return (await import('./sources.js')).runSources(c, h);
  if ('EFGH'.includes(group)) return (await import('./dialogue.js')).runDialogue(c, h);
  throw Error('未注册综合卷脚本');
}
async function play(card, offline, inject) {
  const c = scriptInput(card);
  if (card.memory) c.history = [];
  const h = harness(c);
  h.expect = { plans: 1, web: 0, actors: h.params.ids, final: 'complete', speech: true, approvals: 0 };
  inject?.(h);
  const start = performance.now();
  let result,
    exception = false;
  try {
    if (c.id.startsWith('I')) {
      const { runMemory } = await import('./memory.js');
      result = await runMemory(c, h, card.window, card.memory?.refs, offline);
    } else {
      result = await offline.withReceiver(h.receive, () => scenario(c, h));
    }
  } catch (error) {
    exception = true;
    const location = error.stack?.match(/(?:comprehensive\/[\w-]+|host)\.js:\d+:\d+/u)?.[0];
    h.event('exception', { location });
    h.check('tool', '脚本运行无意外中断', true, false);
    for (const stage of Object.keys(stages)) h.unreached(stage, '中断后的检查', '本题流程未完成');
  }
  const turns = result?.turns ?? (await h.finish());
  h.check('guard', '未经许可的出站尝试', 0, offline.blocked, true);
  if (offline.blocked) throw Error('出站拦截，终止运行。');
  return {
    id: c.id,
    family: c.family,
    actors: c.actors,
    checks: h.checks,
    events: h.events,
    turns,
    exception,
    ms: Math.round(performance.now() - start),
    plans: result?.plans ?? h.plans.filter((p) => p.input).length,
    speeches: result?.speeches ?? h.requests.length,
    ...(result?.memory && { memory: result.memory }),
  };
}
export async function executeSuiteCase(card, offline, inject) {
  // The legacy scripts dispatch by original ID and family. Re-key checks before grading.
  const observe = (h) => {
    h.deps.observeParagraph = (event) => h.event('citation.check', event);
    inject?.(h);
  };
  const row =
    card.origin === '030'
      ? await execute(legacyInput(card), offline, observe)
      : await play(card, offline, observe);
  return {
    ...row,
    id: card.id,
    family: card.family,
    origin: card.origin,
    ref: card.ref,
    volume: card.volume,
    textbook: isTextbook(card),
    checks: row.checks.map((check, i) => ({ ...check, id: card.id + '.' + (i + 1) })),
  };
}
