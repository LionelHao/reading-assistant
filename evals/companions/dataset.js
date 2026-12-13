import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
export const groups = {
  I: '读者意图',
  T: '工具与证据',
  W: '联网授权',
  M: '历史与变化',
  P: '角色约束',
  J: '独立判断',
  G: '多人讨论',
  F: '故障恢复',
};
export const stages = { intent: '意图', tool: '执行', reply: '回复', guard: '权限与可靠性' };
export const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const datasetHash = '7ee821ff97fa71bb8e2540c55910d17cfe57be5a70d06d04d41e35ea8ae0d449';
const text = z.string().trim().min(1),
  many = z.array(text).min(1);
const card = z.strictObject({
  id: text,
  family: text,
  title: text,
  variant: text,
  actors: many,
  mode: z.enum(['单人', '独答', '交叉', '邀请']),
  setup: text,
  materials: z.array(text),
  history: z.array(text),
  steps: many,
  intent: text,
  required: many,
  forbidden: many,
  answer: many,
  review: text,
  good: text,
  bad: text,
  reason: text,
});
export function validateDeck(raw) {
  if (!z.array(card).length(96).safeParse(raw).success || fingerprint(raw) !== datasetHash)
    throw Error('题集与已确认的 030 版本不符，停止执行。');
  return raw;
}
export function loadDeck() {
  return validateDeck(
    Object.keys(groups).flatMap((k) =>
      JSON.parse(
        readFileSync(
          new URL('../../specs/030-companion-cases/cases/' + k + '.json', import.meta.url),
          'utf8',
        ),
      ),
    ),
  );
}
export function scriptInput(card) {
  const { id, family, actors, mode, setup, materials, history, steps } = card;
  return structuredClone({ id, family, actors, mode, setup, materials, history, steps });
}
