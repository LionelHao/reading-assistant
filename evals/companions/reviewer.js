import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Allowlist the blind review data even if a caller passes a full report.
// Untrusted text enters only an inert JSON block and text/value DOM properties.
export function reviewPage(tasks) {
  if (!Array.isArray(tasks) || !tasks.length) throw Error('没有可复核的题目。');
  const deck = tasks.map(({ id, token, actors, materials, history, steps, setup, turns, points }) => ({
    id,
    token,
    actors,
    materials,
    history,
    steps,
    setup,
    turns: turns.map(({ reply, state, sources = [] }) => ({
      reply,
      state,
      sources: sources.map(({ number, title, page, locator, path }) => ({
        number,
        title,
        page,
        locator,
        path,
      })),
    })),
    points: points.map(({ id, criterion }) => ({ id, criterion })),
  }));
  const page = readFileSync(new URL('./reviewer-ui.html', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const script = /<script id="review">([\s\S]*?)<\/script>/u.exec(page)[1];
  const digest = createHash('sha256').update(script).digest('base64');
  const json = JSON.stringify(deck)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026');
  return page.replace('__DIGEST__', digest).replace('__TASKS__', () => json);
}
