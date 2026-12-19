import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { mountPdfSpread, pdfLayout } from '../src/renderer/pdf-spread.js';
import { preferences } from '../src/renderer/spread-controls.js';

test('075 AC-2 双页覆盖每张原页一次，右页可定位，奇数末幅不补空白页', () => {
  for (const count of [1, 2, 3, 4, 11, 100]) {
    const all = [];
    for (let page = 1; page <= count; page++) {
      const pair = pdfLayout(1140, count, page, true);
      assert.equal(pair.page, page);
      assert.ok(pair.numbers.includes(page));
      if (page % 2) all.push(...pair.numbers);
      assert.deepEqual(pdfLayout(640, count, page, true).numbers, [page]);
      assert.deepEqual(pdfLayout(1140, count, page, false).numbers, [page]);
    }
    assert.deepEqual(
      all,
      Array.from({ length: count }, (_, i) => i + 1),
    );
    assert.equal(pdfLayout(1140, count, -10, true).page, 1);
    assert.equal(pdfLayout(1140, count, count + 5, true).page, count);
  }
});

test('075 AC-2 慢请求、失败与关闭都不能提交过期页或保存错误页码', async (t) => {
  const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(html);
  const { document, AbortController, Option } = window;
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  const bindings = {
    window,
    document,
    AbortController,
    Option,
    getComputedStyle: () => ({ getPropertyValue: () => '8px' }),
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  for (const [key, value] of Object.entries(bindings)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, key, prior);
      else delete globalThis[key];
    });
  }
  t.after(() => window.close());
  const pane = document.querySelector('#reading-pane');
  const body = document.querySelector('#document-body');
  const current = { id: 'test', page: 1 };
  pane.scrollTo = pane.scrollBy = () => {};
  body.className = 'source-pdf';
  const saves = [],
    marked = [],
    jobs = [];
  const renderer = {
    pageCount: 6,
    prepare(numbers) {
      const job = Promise.withResolvers();
      jobs.push({
        ...job,
        finish() {
          const rendered = numbers.map((page) => {
            const surface = document.createElement('div');
            surface.className = 'pdf-page';
            surface.dataset.page = page;
            return { surface };
          });
          job.resolve({ rendered, percent: 75 });
        },
      });
      return job.promise;
    },
    cancel() {},
    async close() {},
  };
  const pdf = mountPdfSpread({
    renderer,
    pane,
    body,
    current,
    marks: { setContext: (_, n) => marked.push(n) },
    savePosition: () => saves.push(current.page),
  });
  Object.defineProperty(document.querySelector('.pdf-host'), 'clientWidth', { value: 1140 });
  assert.equal(preferences.double, true);
  const one = pdf.show(1);
  jobs[0].finish();
  assert.equal(await one, true);
  const slow = pdf.show(3);
  const newer = pdf.show(6);
  jobs[2].finish();
  assert.equal(await newer, true);
  jobs[1].finish();
  assert.equal(await slow, false);
  const failed = pdf.show(2);
  jobs[3].reject(Error('synthetic PDF error'));
  assert.equal(await failed, false);
  assert.equal(document.querySelector('#page-number').value, '6');
  const late = pdf.show(1);
  await pdf.close();
  jobs[4].finish();
  assert.equal(await late, false);
  assert.deepEqual(
    [...body.children].map((node) => node.dataset.page),
    ['5', '6'],
  );
  assert.deepEqual(saves, [1, 6]);
  assert.deepEqual(marked, [1, 6]);
  assert.equal(document.querySelector('.pdf-host'), null);
  assert.ok(document.querySelector('#pdf-controls #previous-page'));
  assert.ok(document.querySelector('.workspace-footer #reader-status'));
});
