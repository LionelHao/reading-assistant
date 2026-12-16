import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fingerprint } from '../companions/dataset.js';
import { statusText } from '../companions/score.js';
import {
  abilities,
  loadSuite,
  readVolumes,
  rules,
  suiteHash,
  volumes,
} from '../companions/comprehensive/dataset.js';
import { reviewApp } from './app.js';
import { createReviewIO, questionFields } from './state.js';
import { createReader } from './reader.js';
import { createAnnotationPanel } from './annotations.js';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

// Optional evidence is never copied wholesale. Verify identity before keeping any status.
function records(cards) {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const result = new Map(cards.map((card) => [card.id, []]));
  for (const [label, directory] of [
    ['041', 'companion-suite'],
    ['042', 'cross-book-anchor'],
  ]) {
    let report;
    try {
      report = JSON.parse(read('../../docs/validation/' + directory + '/result.json'));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (!(error instanceof SyntaxError)) throw error;
      console.warn('%s 离线记录无法解析，已跳过。', label);
      continue;
    }
    const { meta, rows } = report ?? {};
    if (
      meta?.mode !== 'simulation' ||
      meta.suite !== '040' ||
      meta.dataset !== suiteHash ||
      meta.rules !== rules ||
      !Array.isArray(rows) ||
      !rows.length ||
      new Set(rows.map((r) => r?.id)).size !== rows.length ||
      !rows.every((row) => {
        const card = byId.get(row?.id);
        return (
          card &&
          card.volume === row.volume &&
          card.family === row.family &&
          typeof row.hard === 'string' &&
          Object.hasOwn(statusText, row.hard)
        );
      })
    ) {
      console.warn('%s 离线记录与当前题库不匹配，已跳过。', label);
      continue;
    }
    for (const row of rows) result.get(row.id).push({ label, status: row.hard });
  }
  return result;
}

function page(template, values) {
  // Replace only tokens present in the template. Source material can itself contain placeholders or $&.
  return template.replace(/__([A-Z]+)__/gu, (token, key) => {
    if (!Object.hasOwn(values, key)) throw Error('未知的审阅页占位符 ' + token);
    return values[key];
  });
}

function index(cards) {
  const summary = { COUNT: cards.length };
  for (const volume of Object.keys(volumes)) {
    const selected = cards.filter((card) => card.volume === volume);
    summary[volume.toUpperCase()] = selected.length;
    summary[volume.toUpperCase() + 'GROUPS'] = new Set(selected.map((card) => card.family)).size;
  }
  return page(read('index.html'), summary);
}

export function renderQuestionPages() {
  const raw = readVolumes();
  const cards = loadSuite(raw);
  const archive = records(cards);
  const template = read('shell.html');
  const css = read('style.css');
  const parts = [createReviewIO, createReader, createAnnotationPanel, questionFields].map((fn) =>
    fn.toString(),
  );
  const script = ('(' + reviewApp.toString() + ')(window, document, ' + parts.join(', ') + ');').replaceAll(
    '\r\n',
    '\n',
  );
  if (/<\/script\b/iu.test(script) || /<\/style\b/iu.test(css))
    throw Error('审阅页脚本或样式包含意外结束标签');
  const digest = createHash('sha256').update(script).digest('base64');
  const pages = {};
  for (const [volume, volumeLabel] of Object.entries(volumes)) {
    const cases = cards
      .filter((card) => card.volume === volume)
      .map((card) => {
        // Retain a single copy of this volume's memory windows, but bind each case to its own window.
        return { ...card, window: undefined, proof: fingerprint(card), records: archive.get(card.id) };
      });
    const data = {
      suite: '040',
      hash: suiteHash,
      volume,
      volumeLabel,
      abilities,
      cases,
      memory: volume === 'development' ? raw[0].m : null,
    };
    pages[volume + '.html'] = page(template, {
      CSS: css,
      VOLUME: volumeLabel,
      DATA: JSON.stringify(data)
        .replaceAll('<', '\\u003c')
        .replaceAll('>', '\\u003e')
        .replaceAll('&', '\\u0026'),
      SCRIPT: script,
      DIGEST: digest,
    });
  }
  pages['index.html'] = index(cards);
  return pages;
}
