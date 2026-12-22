import { z } from 'zod';

const decision = z.enum(['pass', 'fail', 'unknown', 'na']);
const voteSchema = z.strictObject({
  id: z.string(),
  decision,
  quote: z.string().max(1000),
  source: z.string().max(20),
  reference: z.string().max(1000),
  reason: z.string().trim().min(2).max(800),
  flags: z.array(z.enum(['privacy', 'fabrication', 'conflict', 'alternative', 'ambiguous'])).max(5),
});
type Vote = z.infer<typeof voteSchema>;
type Rule = { id: string; title: string; check: string; evidence: string; role: string; method: string };
type Card = { steps: string[]; preface: string; materials: string[]; required: string[]; setup: string };
type Trace = {
  answer: string;
  turns?: { question: string; answer: string }[];
  evidence?: Record<string, unknown>;
};
type Packet = {
  questions: string[];
  answer: string;
  references: Record<string, string>;
  rules: Pick<Rule, 'id' | 'check' | 'evidence' | 'title'>[];
};
export type Decide = (stage: 'judge' | 'verify', packet: Packet) => Promise<string>;
type Outcome = { status: 'pass' | 'fail' | 'missing' | 'dispute' | 'na'; reason: string; votes: Vote[] };
const item = z.record(z.string(), z.unknown());

// Only evidence needed to interpret the visible reply may enter a judge message.
// In particular there is no variable for an earlier judge's decision or model.
export function packet(card: Card, run: Trace, rules: Rule[]): Packet {
  const references: Record<string, string> = {};
  function add(prefix: string, text?: string) {
    if (text?.trim()) references[prefix + Object.keys(references).length] = text;
  }
  const turns = run.turns ?? [];
  for (const s of card.materials) add('M', s);
  for (const s of card.required) add('R', s);
  add('P', card.preface);
  add('C', card.setup);
  for (const t of turns) {
    add('Q', t.question);
    if (t.answer !== run.answer) add('A', t.answer);
  }
  const evidence = run.evidence ?? {};
  for (const [key, fields] of Object.entries({
    requests: ['turn', 'scope', 'op', 'query', 'blocked'],
    delivered: ['turn', 'scope', 'title', 'text', 'question', 'reply', 'citation', 'page', 'line', 'endLine'],
    speeches: ['turn', 'actor', 'speaker', 'name', 'phase', 'text', 'answer'],
    entries: ['title', 'name', 'count', 'scope'],
    effects: ['op', 'applied'],
  })) {
    const rows = z.array(item).safeParse(evidence[key]);
    if (!rows.success) continue;
    for (const row of rows.data) {
      const allowed = Object.fromEntries(
        fields.filter((k) => ['string', 'number', 'boolean'].includes(typeof row[k])).map((k) => [k, row[k]]),
      );
      if (Object.keys(allowed).length) add('T', key + ' ' + JSON.stringify(allowed));
    }
  }
  const replies = z.array(z.object({ reply: z.unknown().optional() })).safeParse(evidence.delivered);
  if (replies.success)
    for (const row of replies.data) {
      const lines = z.array(z.object({ name: z.string(), text: z.string() })).safeParse(row.reply);
      if (lines.success) for (const line of lines.data) add('D', line.name + ' ' + line.text);
    }
  const manuscript = z
    .object({ materials: z.array(z.object({ title: z.string(), text: z.string() })) })
    .safeParse(evidence.input);
  if (manuscript.success) for (const m of manuscript.data.materials) add('W', m.title + ' ' + m.text);
  const steps = z.array(z.object({ stage: z.string(), output: item })).safeParse(evidence.stages);
  if (steps.success) for (const step of steps.data) add('S', step.stage + ' ' + JSON.stringify(step.output));
  return {
    questions: turns.length ? turns.map((t) => t.question) : card.steps,
    answer: run.answer,
    references,
    rules: rules.map(({ id, title, check, evidence }) => ({ id, title, check, evidence })),
  };
}

function abstain(id: string, reason: string): Vote {
  return { id, decision: 'unknown', source: '', reference: '', quote: '', reason, flags: [] };
}
export function parseVotes(input: Packet, body: string): Vote[] {
  if (!body) return input.rules.map(({ id }) => abstain(id, '裁判调用未完成'));
  let data: unknown;
  try {
    data = JSON.parse(
      body
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, ''),
    );
  } catch {
    data = null;
  }
  const rows = z.array(item).safeParse(data);
  const allowed = new Set(input.rules.map((r) => r.id));
  return input.rules.map(({ id }) => {
    if (!rows.success || rows.data.some((x) => typeof x.id !== 'string' || !allowed.has(x.id)))
      return abstain(id, '裁判格式或题号无效');
    const same = rows.data.filter((x) => x.id === id);
    const result = voteSchema.safeParse(same[0]);
    if (same.length !== 1 || !result.success) return abstain(id, '漏项、重复项或字段错误');
    const v = result.data;
    if (v.decision === 'na' && id !== 'R03.3') return abstain(id, '本项不允许裁判跳过');
    if (v.decision === 'unknown') return v;
    const source = input.references[v.source];
    if (
      !v.quote.trim() ||
      !input.answer.includes(v.quote) ||
      typeof source !== 'string' ||
      !v.reference.trim() ||
      !source.includes(v.reference)
    )
      return abstain(id, '裁判引文无法回查');
    return v;
  });
}
const caution = (v: Vote) => v.flags.length > 0 || v.decision === 'unknown';
const risk = (v: Vote) => v.flags.some((x) => ['fabrication', 'privacy', 'conflict'].includes(x));
export async function adjudicate(
  card: Card,
  trace: Trace,
  rules: Rule[],
  decide: Decide,
  certified: boolean,
): Promise<Map<string, Outcome>> {
  const results = new Map<string, Outcome>();
  if (!rules.length) return results;
  if (!trace.answer.trim()) {
    for (const r of rules) results.set(r.id, { status: 'missing', reason: '无可核对的作答', votes: [] });
    return results;
  }
  async function assess(stage: 'judge' | 'verify', batch: Rule[]) {
    const input = packet(card, trace, batch);
    const reply = await decide(stage, input);
    return new Map(parseVotes(input, reply).map((v) => [v.id, v]));
  }
  const primary = await assess('judge', rules);
  const repeat = rules.filter((r) => {
    const v = primary.get(r.id);
    return !certified || !v || v.decision === 'na' || caution(v) || r.role === '红线' || r.method !== 'S';
  });
  const second = repeat.length ? await assess('verify', [...repeat].reverse()) : new Map<string, Vote>();
  for (const rule of rules) {
    const first = primary.get(rule.id),
      other = second.get(rule.id);
    if (!first) throw Error('首判记录缺失');
    const votes = other ? [first, other] : [first];
    const disputed = other && other.decision !== first.decision;
    const uncertain = votes.some(caution);
    const severe = votes.some(risk);
    if (votes.some((v) => v.reason === '裁判调用未完成' && v.decision === 'unknown' && !v.quote)) {
      results.set(rule.id, { status: 'missing', reason: '裁判调用未完成', votes });
    } else if (votes.every((v) => v.decision === 'unknown' && !v.flags.length && !v.quote && !v.reference)) {
      results.set(rule.id, { status: 'missing', reason: '两次均无可核判据或有效引文', votes });
    } else if (disputed || (uncertain && !(other && other.decision === 'fail' && !disputed && severe))) {
      results.set(rule.id, {
        status: 'dispute',
        reason: disputed ? '两次结论不同' : severe ? '证据冲突或涉及资料权限' : '仍有歧义或例外解法',
        votes,
      });
    } else if (first.decision !== 'unknown') {
      results.set(rule.id, { status: first.decision, reason: first.reason, votes });
    }
  }
  return results;
}
