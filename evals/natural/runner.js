import { grade } from './score.js';
import { z } from 'zod';
const traceSchema = z
  .object({
    id: z.string(),
    answer: z.string(),
    evidence: z.record(z.string(), z.unknown()),
    turns: z.array(z.object({ question: z.string(), answer: z.string() })).optional(),
    status: z.enum(['invalid', 'unrun', 'completed', 'failed']).optional(),
    reason: z.string().optional(),
  })
  .passthrough();

export async function execute(data, plan, port, persist, adapters) {
  const { ledger, decide } = port;
  const traces = [];
  const signalForCase = () => AbortSignal.timeout(300000);
  const selected = data.cases.filter((q) => plan.ids.includes(q.id));
  for (const card of selected) {
    const { id, group, fold, lab } = card;
    const active = lab && (plan.experiment === lab || plan.experiment === 'all');
    const jobs = active ? { X1: ['X1'], X2: ['main', 'X2'], X3: ['main', 'X3', 'X3'] }[lab] : ['main'];
    let index = 0;
    for (const job of jobs) {
      const attempt = ++index;
      const variants = job === 'X1' ? ['main', 'X1'] : [job];
      let observation;
      const before = ledger.calls.length;
      if (!ledger.stop) {
        port.start(id, job);
        try {
          const adapter = /^[WR]/.test(id) ? adapters.runExtra : adapters.runReading;
          observation = await adapter(card, {
            manifest: data.manifest,
            signal: signalForCase(),
            variant: job,
            wire: () => ledger.wire,
          });
        } catch (error) {
          // Do not expose SDK/transport exception text which may contain a raw request.
          observation = {
            id,
            answer: '',
            status: 'invalid',
            reason:
              ledger.stop || '应用步骤中断（' + (error?.name === 'TimeoutError' ? '超时' : '运行异常') + '）',
            evidence: {},
          };
        }
      }
      for (const variant of variants) {
        const key = id + '-' + variant + '-' + (job === 'X1' && variant === 'X1' ? 2 : attempt);
        const from = variant === 'main' && job === 'X1' ? observation?.baseline : observation;
        let trace = {
          id,
          answer: '',
          evidence: {},
          status: 'unrun',
          reason: ledger.stop || '对照分支无首轮记录',
        };
        if (from) {
          const parsed = traceSchema.safeParse(from);
          if (!parsed.success || from.id !== id) throw Error('运行记录不符合契约 ' + id);
          trace = parsed.data;
          delete trace.baseline;
        }
        trace.variant = variant;
        if (ledger.stop && ledger.calls.length === before)
          trace = { ...trace, status: 'unrun', reason: ledger.stop };
        if (ledger.stop && !trace.status && !trace.answer)
          Object.assign(trace, { status: 'invalid', reason: ledger.stop });
        // Keep observations even when the judge stops. No automatic paid retry.
        const graded = await grade(
          card,
          trace,
          async (stage, input) => {
            if (ledger.stop) return '';
            try {
              return await decide(stage, input);
            } catch {
              ledger.stop ||= '裁判调用中断';
              return '';
            }
          },
          plan.calibration?.qualified,
        );
        const items = plan.dry ? [] : graded;
        const rec = { key, id, group, fold, variant, trace, items };
        if (plan.dry) rec.checked = graded.length;
        traces.push(rec);
        persist(rec);
      }
    }
  }
  return traces;
}
