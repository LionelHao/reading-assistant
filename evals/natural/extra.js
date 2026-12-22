import { homedir } from 'node:os';
import { join } from 'node:path';
import { runManuscript } from './extra-writing.js';
import { runReview } from './extra-review.js';
import { InvalidFixture } from './extra-source.js';

// The outer host owns the transport, budget and per-case request observer.
export async function runExtra(
  card,
  {
    manifest,
    signal = new AbortController().signal,
    variant = 'main',
    wire,
    home = join(homedir(), 'Library', 'Application Support', '阅读助理'),
    vault = join(homedir(), 'vaults', 'dev-brain'),
  } = {},
) {
  const { id } = card;
  try {
    signal.throwIfAborted();
    const context = { manifest, signal, variant, home, vault, wire };
    const evidence = { requests: [], effects: [], delivered: [] };
    const question = card.steps[0];
    let answer;
    if (/^W0[1-8]$/u.test(id)) answer = await runManuscript(card, context, evidence);
    else if (/^R0[1-4]$/u.test(id)) answer = await runReview(card, context, evidence);
    else throw new InvalidFixture('未知的写作或回顾题。');
    signal.throwIfAborted();
    const termination = evidence.failure ? { status: 'failed', reason: evidence.failure } : {};
    return { id, answer, turns: [{ question, answer }], evidence, ...termination };
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof InvalidFixture)) throw error;
    return { id, status: 'invalid', reason: error.message, answer: '', evidence: {} };
  }
}
