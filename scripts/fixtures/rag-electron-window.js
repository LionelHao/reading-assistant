import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

async function recordTurns(api, { turns, update }) {
  const view = globalThis.document.querySelector('#reading-pane');
  const paper = view.querySelector('.spread-paper');
  const seek = view.querySelector('.spread-seek');
  const next = view.querySelector('.spread-next');
  const frame = () => new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
  const clock = () => globalThis.performance.timeOrigin + globalThis.performance.now();
  seek.value = 0;
  seek.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
  await frame();
  await frame();
  const columns = Number(paper.dataset.columns);
  if (columns !== 2 || paper.dataset.start !== '0' || Number(paper.dataset.pages) <= turns * columns)
    throw Error('合成 TXT 的初始位置或页数不符合预期');
  const effect = view.querySelector('.spread-effect').dataset.effect;
  const samples = [];
  const frames = [];
  // The unattended window can lose macOS key focus between button clicks.
  // Keep the actual reader's input listeners active without raising it over
  // another app. Count every simulated focus event in the benchmark result.
  let focusEvents = 0;
  let blurred = !globalThis.document.hasFocus();
  const onBlur = () => {
    blurred = true;
  };
  globalThis.addEventListener('blur', onBlur);
  let last = await frame();
  for (let n = 0; n < turns; n++) {
    if (blurred) {
      if (!globalThis.document.hasFocus()) {
        globalThis.dispatchEvent(new globalThis.Event('focus'));
        focusEvents++;
      }
      blurred = false;
    }
    if (next.disabled || !next.getClientRects().length) throw Error('下一幅按钮不可用');
    const start = clock();
    next.click();
    if (effect !== 'none' && !paper.classList.contains('spread-moving')) {
      const doc = globalThis.document;
      throw Error(
        '翻页动效未开始 ' +
          JSON.stringify({
            n,
            focus: doc.hasFocus(),
            dialog: doc.querySelector('dialog[open]')?.id,
            collapsed: globalThis.getSelection()?.isCollapsed,
            start: paper.dataset.start,
          }),
      );
    }
    const status = api.discussion.indexStatus();
    do {
      const timestamp = await frame();
      frames.push(timestamp - last);
      last = timestamp;
      if (clock() - start > 5000) throw Error('翻页未结束');
    } while (paper.classList.contains('spread-moving'));
    const end = clock();
    const page = Number(paper.dataset.start);
    if (page !== columns * (n + 1) || Number(seek.value) !== n + 1) throw Error('翻页位置不连续');
    const { shelf } = await status;
    const progress = shelf.documents[update];
    samples.push({ start, end, page, indexed: progress?.indexed, state: progress?.state });
  }
  globalThis.removeEventListener('blur', onBlur);
  return { effect, columns, pages: Number(paper.dataset.pages), samples, frames, focusEvents };
}

export async function measureWindow({ root, invoke, dialog }) {
  async function announce(name, data) {
    const target = join(root, name);
    await writeFile(target + '.tmp', JSON.stringify(data));
    await rename(target + '.tmp', target);
  }
  const reading = join(root, 'reading.txt');
  const reference = join(root, 'reference.txt');
  const addition = join(root, 'additional.txt');
  const fixture = (n, phrase) =>
    Array.from(
      { length: n },
      (_, i) => ('probe' + (i % 48) + ' 记录 ' + i + ' ' + phrase.repeat(80)).slice(0, 549) + '\n',
    ).join('');
  await writeFile(reading, fixture(160, '海边的航标每隔几秒钟闪烁一次。帆船沿着海岸缓慢航行。'));
  await writeFile(reference, fixture(1888, 'reference passage '));
  await writeFile(addition, fixture(2688, 'excluded passage '));
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [reading] });
  await invoke(() => {
    globalThis.document.querySelector('#import-empty').click();
    globalThis.document.querySelector('[data-import-kind="file"]').click();
    globalThis.document.querySelector('#choose-files').click();
  });
  const book = await invoke(async (api) => {
    const doc = globalThis.document;
    const deadline = Date.now() + 10000;
    async function waitFor(ready) {
      while (!ready()) {
        if (Date.now() >= deadline) throw Error('等待合成资料超时 ' + ready);
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    }
    await waitFor(() => doc.querySelector('[data-book]'));
    const id = (await api.library.list()).items[0].id;
    doc.querySelector('[data-book]').click();
    await waitFor(() => doc.querySelector('#reading-pane .spread-paper')?.dataset.columns === '2');
    await waitFor(() => !doc.querySelector('#open-discussion').disabled);
    return id;
  });
  const add = (file) =>
    invoke(async (api, file) => {
      const { data, error } = await api.library.addFile(file);
      if (error) throw Error(error);
      return data.item.id;
    }, file);
  async function progress(id, state) {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const { shelf } = await invoke((api) => api.discussion.indexStatus());
      const row = shelf.documents[id];
      if (row?.state === state && row.indexed > 0) return shelf;
      await pause(30);
    }
    throw Error('等待索引超时 ' + state);
  }
  await progress(book, 'ready');
  const other = await add(reference);
  const initial = await progress(other, 'ready');
  assert.equal(initial.indexed, 2048);
  await invoke((api) => api.refreshCloud());
  const turns = 20;
  const baseline = await invoke(recordTurns, { turns });
  console.log('RAG_BASELINE_DONE', baseline.effect, baseline.pages);
  await announce('ready.json', [book, other]);
  const deadline = Date.now() + 15000;
  while (!existsSync(join(root, 'connected'))) {
    if (Date.now() > deadline) throw Error('独立服务未就绪');
    await pause(20);
  }
  // Model calls are intercepted by the smoke test. Space out only the new
  // document batches so the actual SQLite commits span the animation sample.
  const batchDelayMs = 125;
  const offline = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (url === 'http://127.0.0.1:11434/api/embed') await pause(batchDelayMs);
    return offline(url, init);
  };
  const start = performance.now();
  const update = await add(addition);
  await progress(update, 'indexing');
  await announce('turning', true);
  const loaded = await invoke(recordTurns, { turns, update });
  await announce('turned', true);
  const final = await progress(update, 'ready');
  const importMs = Math.round(performance.now() - start);
  assert.equal(final.indexed, 4736);
  assert.equal(final.total, final.indexed);
  await announce('window.json', {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    initial: initial.indexed,
    final: final.indexed,
    importMs,
    batchDelayMs,
    baseline,
    loaded,
  });
}
