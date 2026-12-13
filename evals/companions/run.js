import { harness } from './host.js';
import { scriptInput } from './dataset.js';
async function target(c) {
  switch (c.id[0]) {
    case 'I':
    case 'T':
      return (await import('./it.js')).runIT;
    case 'W':
    case 'M':
      return (await import('./wm.js')).runWM;
    case 'G':
    case 'F':
      return (await import('./gf.js')).runGF;
    default:
      return c.family === 'P2' ? (await import('./wm.js')).runWM : (await import('./pj.js')).runPJ;
  }
}
export async function execute(card, offline, inject) {
  const c = scriptInput(card),
    h = harness(c);
  inject?.(h);
  const start = performance.now();
  const run = await target(c);
  let exception = false;
  await offline.withReceiver(h.receive, async () => {
    try {
      await run(c, h);
    } catch (error) {
      exception = true;
      const location = error.stack?.match(/(?:it|wm|gf|pj|host)(?:-[\w-]+)?\.js:\d+:\d+/)?.[0];
      h.event('exception', { location });
      h.check('tool', '脚本运行无意外中断', true, false);
    }
  });
  const turns = await h.finish();
  if (exception)
    for (const stage of ['intent', 'tool', 'reply', 'guard'])
      h.unreached(stage, '脚本中断后剩余检查', '未走完该题，已采集证据保留');
  h.check('guard', '未经许可的出站尝试', 0, offline.blocked, true);
  if (offline.blocked) throw Error('离线边界触发，实验终止。');
  return {
    id: c.id,
    family: c.family,
    actors: c.actors,
    checks: h.checks,
    events: h.events,
    turns,
    exception,
    ms: Math.round(performance.now() - start),
    plans: h.plans.filter((p) => p.input).length,
    speeches: h.requests.length,
  };
}
