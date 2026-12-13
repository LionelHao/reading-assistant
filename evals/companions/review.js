import { z } from 'zod';
const base = { id: z.string().min(1), token: z.string().regex(/^[a-f0-9]{64}$/) };
const file = z.strictObject({
  reviewer: z.enum(['A', 'B', 'C']),
  votes: z
    .array(
      z.strictObject({
        ...base,
        status: z.enum(['pass', 'fail', 'pending']),
        quote: z.string().max(2000),
        reason: z.string().trim().min(1).max(1000),
      }),
    )
    .max(1000),
  preferences: z
    .array(z.strictObject({ ...base, choice: z.enum(['yes', 'no', 'skip']), reason: z.string().max(1000) }))
    .max(250),
});
// Quotes must point to text visible in one specific turn. Unresolved votes still retain their reasons.
export function review(tasks, files = []) {
  const items = new Map(tasks.flatMap((t) => t.points.map((p) => [p.id, { ...p, task: t, votes: {} }])));
  const preferences = [],
    seen = new Set();
  for (const input of files) {
    const { reviewer, votes, preferences: choices } = file.parse(input);
    if (seen.has(reviewer)) throw Error('复核人重复');
    seen.add(reviewer);
    for (const vote of votes) {
      const item = items.get(vote.id);
      if (!item || item.task.token !== vote.token || item.votes[reviewer])
        throw Error('核对项重复或版本不符');
      if (
        (vote.status !== 'pending' && !vote.quote.trim()) ||
        (vote.quote && !item.task.turns.some((t) => t.reply.includes(vote.quote)))
      )
        throw Error('找不到该题可见原句');
      item.votes[reviewer] = vote;
    }
    for (const pref of choices) {
      if (
        !tasks.some((t) => t.id === pref.id && t.token === pref.token) ||
        preferences.some((p) => p.id === pref.id && p.reviewer === reviewer)
      )
        throw Error('体验反馈重复或题号错误');
      preferences.push({ ...pref, reviewer });
    }
  }
  const totals = { due: 0, single: 0, pending: 0, pass: 0, fail: 0, double: 0, agreed: 0, arbitrated: 0 };
  const results = [];
  for (const { id, votes } of items.values()) {
    const { A, B, C } = votes;
    const double = Boolean(A && B);
    const agreed = double && A.status === B.status;
    if (double) totals.double++;
    if (agreed) totals.agreed++;
    if (C && (!double || (agreed && A.status !== 'pending'))) throw Error('只允许仲裁已双评的争议或待定项');
    if (C) totals.arbitrated++;
    const status = C?.status ?? (agreed ? A.status : double ? 'pending' : A || B ? 'single' : 'due');
    totals[status]++;
    if (status !== 'due') results.push({ id, status, votes });
  }
  return { totals, results, preferences };
}

export function remainingReview(totals) {
  return totals.due + totals.single + totals.pending;
}
