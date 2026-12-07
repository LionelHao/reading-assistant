import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { createChapterStudy } from '../src/main/chapter-study.js';

const document = 'chapter-fixture';
const chapterId = 1;

async function fixture(t, count) {
  const folder = await mkdtemp(join(tmpdir(), 'chapter-study-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'study.sqlite3');
  const pages = Array.from({ length: count }, (_, index) => `第 ${index + 1} 页正文。` + '实验说明'.repeat(185));
  const spans = pages.map((text, index) => ({
    kind: 'library', document, page: index + 1, text, sourceStart: 0, sourceEnd: text.length,
  }));
  const library = { text: async () => ({ item: { id: document, kind: 'pdf' }, body: { pages } }) };
  const shelf = { bookChapters: () => [{ id: chapterId, title: '第一章', path: '第一章', page: 1, lastPage: count, spans }] };
  const model = { model: 'fixture', baseUrl: 'http://127.0.0.1', apiKey: 'fixture-key' };
  return { open: generate => createChapterStudy(path, library, shelf, { generate, configuration: () => model }), model, pages };
}

function valid(ref) {
  return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({
    summary: [{ text: '章节要点', refs: [ref] }],
    points: [{ title: '原理', aliases: ['原理说明'], kind: '概念', text: '解释', refs: [ref] }],
  }) }], usage: { input: 50, output: 25, cacheRead: 4 } };
}

async function until(study, state) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const chapter = study.view(document).chapters[0];
    if (chapter.state === state) return chapter;
    await setTimeout(10);
  }
  assert.fail('未进入 ' + state + '，实际为 ' + study.view(document).chapters[0].state);
}

test('提炼切分长章，暂停后用持久化批次续跑，缓存按模型失效', async t => {
  const { open, pages, model } = await fixture(t, 33);
  const calls = [];
  const entered = Promise.withResolvers();
  let pauseNext = true;
  function generate({ messages, signal }) {
    const data = JSON.parse(messages.at(-1).content);
    calls.push(data);
    return { async result() {
      if (pauseNext && calls.length === 2) {
        pauseNext = false;
        entered.resolve();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return { stopReason: 'aborted', content: [] };
      }
      return valid(data.spans?.[0].id || data.items[0].summary[0].refs[0]);
    } };
  }
  const first = open(generate);
  await first.start(document, chapterId);
  await entered.promise;
  first.cancel(document);
  assert.equal((await until(first, 'paused')).completed, 1);
  const reopened = open(generate);
  assert.equal(reopened.view(document).chapters[0].state, 'paused');
  await reopened.start(document);
  const chapter = await until(reopened, 'ready');
  assert.equal(chapter.completed, chapter.batches);
  assert.ok(chapter.batches > 2);
  const extracted = calls.filter(call => call.spans);
  assert.equal(extracted.filter(call => call.spans[0].id === 1).length, 1);
  assert.ok(extracted.every(call => call.spans.reduce((length, span) => length + span.text.length, 0) <= 12_000));
  for (const entry of [...chapter.summary, ...chapter.points]) {
    assert.ok(entry.sources.length);
    assert.equal(entry.sources[0].text, pages[entry.sources[0].page - 1]);
  }
  await reopened.start(document, chapterId);
  assert.equal(reopened.view(document).chapters[0].usage.length, calls.length);
  assert.equal(reopened.ready(document).length, 1);
  model.model = 'changed';
  assert.equal(reopened.view(document).chapters[0].state, 'missing');
  assert.equal(reopened.ready(document).length, 0);
});

test('未知原文编号被拦截并记录重试，未验证结果不参与问答', async t => {
  const { open, pages } = await fixture(t, 1);
  let invalid = true;
  const study = open(() => ({ result: async () => valid(invalid ? 999 : 1) }));
  await study.start(document);
  const failed = await until(study, 'failed');
  assert.equal(failed.usage.length, 2);
  assert.ok(failed.usage.every(run => run.invalid));
  assert.equal(study.overview(document, pages, true)[0].ready, false);
  assert.equal(study.ready(document).length, 0);
  invalid = false;
  await study.start(document, chapterId);
  const ready = await until(study, 'ready');
  assert.equal(ready.usage.length, 3);
  const overview = study.overview(document, pages, true)[0];
  assert.equal(overview.ready, true);
  assert.equal(overview.sources[0].text, pages[0]);
});
