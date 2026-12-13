import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { fingerprint, loadDeck, scriptInput } from '../dataset.js';

export const suiteHash = '585a5525a2823167d8207e42cf2e9a0604b1cbfc98a7921657b7c4dc200693b9';
export const rules = '041.1';
export const abilities = {
  A: ['意图与交流分寸', 10, 25],
  B: ['精读与整书理解', 14, 35],
  C: ['查证、引用与联网', 12, 30],
  D: ['跨书与跨领域联想', 8, 20],
  E: ['启发式思考', 15, 38],
  F: ['人格与独立判断', 12, 30],
  G: ['多轮讨论与修正', 9, 22],
  H: ['多伙伴协作与交锋', 6, 15],
  I: ['记忆与思想发现', 10, 25],
  J: ['授权、中止与恢复', 4, 10],
};
export const suiteGroups = Object.fromEntries(
  Object.entries(abilities).map(([key, [title]]) => [key, title]),
);
export const volumes = { development: '开发卷', reserved: '预留卷' };
const text = z.string().min(1),
  many = z.array(text).min(1);
const question = z.strictObject({
  id: z.string().regex(/^[A-J]\d{2}$/u),
  family: text,
  title: text,
  variant: text,
  actors: many,
  mode: z.enum(['单人', '邀请', '交叉', '独答']),
  setup: text,
  materials: many,
  history: z.array(text),
  steps: many,
  origin: z.enum(['030', '039', '007', '章节', '021', '新编']),
  ref: z.string(),
});
const criteria = z.strictObject({
  intent: text,
  required: many,
  forbidden: many,
  answer: many,
  review: text,
  good: text,
  bad: text,
  reason: text,
  first: z.enum(['甲', '乙']),
  memory: z
    .strictObject({
      key: text,
      refs: z
        .array(
          z.strictObject({
            source: text,
            position: z.number().int().min(1).max(24),
            rounds: z.array(z.number().int().positive()).min(1),
          }),
        )
        .min(1),
      story: text,
      rival: z.array(z.number()),
      near: z.array(z.number()),
    })
    .optional(),
});
export function readVolumes() {
  return Object.keys(volumes).map((volume) => {
    const read = (name) =>
      JSON.parse(
        readFileSync(
          new URL('../../../specs/040-companion-250/' + volume + '/' + name + '.json', import.meta.url),
          'utf8',
        ),
      );
    return { q: read('questions'), c: read('criteria'), m: volume === 'development' ? read('memory') : null };
  });
}
export function loadSuite(raw = readVolumes()) {
  if (fingerprint(raw) !== suiteHash) throw Error('与已确认的 040 题集不符。');
  const original = new Map(loadDeck().map((card) => [card.id, card]));
  const families = new Map(),
    sources = new Set();
  const cards = raw.flatMap(({ q, c, m }, index) => {
    const volume = Object.keys(volumes)[index];
    const items = z
      .array(question)
      .length(index ? 50 : 200)
      .parse(q);
    if (Object.keys(c).length !== items.length) throw Error('判据数量不符');
    return items.map((item) => {
      const { id, origin, ref, family } = item;
      if ((families.has(family) && families.get(family) !== volume) || (index && ref))
        throw Error('预留故事不独立');
      families.set(family, volume);
      if (ref) sources.add(origin + '/' + ref);
      const answer = criteria.parse(c[id]);
      if (origin === '030' && !isDeepStrictEqual(legacyInput(item), scriptInput(original.get(ref))))
        throw Error('030 来源不符');
      let window;
      if (origin === '039') {
        const w = m.windows[answer.memory.key];
        if (w.sessions.length !== 124 || w.sessions.some((s) => !m.texts[s.text]))
          throw Error('历史窗口不完整');
        window = { ...w, texts: Object.fromEntries(w.sessions.map((s) => [s.text, m.texts[s.text]])) };
      }
      return { ...item, ...answer, volume, window };
    });
  });
  if (
    families.size !== 129 ||
    sources.size !== 120 ||
    new Set(cards.map((c) => c.id)).size !== 250 ||
    Object.entries(abilities).some(
      ([key, [, , size]]) => cards.filter((c) => c.id.startsWith(key)).length !== size,
    )
  )
    throw Error('综合卷规模有误');
  return cards;
}
export function legacyInput(card) {
  return { ...scriptInput(card), id: card.ref, family: card.family.slice(4) };
}
export function isTextbook(card) {
  return ['007', '章节'].includes(card.origin);
}
