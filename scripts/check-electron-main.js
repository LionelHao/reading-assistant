import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, session, shell } from 'electron';

const root = process.env.READING_CHECK_ROOT;
assert(root && realpathSync(join(root, 'app')) === realpathSync(app.getAppPath()));
for (const key of ['home', 'appData', 'userData', 'sessionData', 'crashDumps', 'logs', 'temp']) {
  const folder = join(root, key === 'temp' ? 'tmp' : key);
  mkdirSync(folder, { recursive: true });
  app.setPath(key, folder);
  assert.equal(realpathSync(app.getPath(key)), realpathSync(folder));
}

// Neither subprocesses (notably gh) nor the default Chromium session may reach a service.
const unexpected = [];
function deny() {
  unexpected.push('external process or socket');
  throw new Error('Electron smoke test blocks subprocesses and sockets');
}
for (const method of ['exec', 'execFile', 'spawn', 'fork', 'execSync', 'execFileSync', 'spawnSync'])
  childProcess[method] = deny;
Socket.prototype.connect = deny;
syncBuiltinESMExports();
app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    const allowed = ['reader:', 'file:', 'data:', 'blob:'].includes(new URL(details.url).protocol);
    if (!allowed) unexpected.push('renderer network');
    done({ cancel: !allowed });
  });
});

const calls = [];
const traceBatches = [];
const webQueries = [];
const pageReads = [];
// Exercise the source button and its production IPC boundary without launching a real browser.
const originalPage = Promise.withResolvers();
shell.openExternal = async (url) => originalPage.resolve(url);
const publicPage = 'https://public.example/climate';
const webExcerpt = '大气河是大气中狭长的水汽输送带，可以输送大量水汽。';
let embeddingsOnline = false;
let embeddingBatches = 0;
globalThis.fetch = async (input, options) => {
  const url = String(input);
  if (url === 'https://api.smith.langchain.com/runs/batch' && process.env.READING_CHECK_TRACE === 'full') {
    traceBatches.push(JSON.parse(Buffer.from(options.body).toString('utf8')).post);
    return new Response('{}', { status: 200 });
  }
  if (url === 'http://127.0.0.1:11434/api/tags') {
    return embeddingsOnline
      ? Response.json({ models: [{ name: 'bge-m3:latest', digest: 'fixture-digest' }] })
      : new Response(null, { status: 503 });
  }
  if (url === 'http://127.0.0.1:11434/api/embed' && embeddingsOnline) {
    embeddingBatches++;
    const { input } = JSON.parse(options.body);
    return Response.json({ embeddings: input.map(() => Array(1024).fill(1)) });
  }
  if (url === 'https://api.deepseek.com/v1/tools/search') {
    assert.equal(options.headers.authorization, 'Bearer fixture-search-only');
    webQueries.push(JSON.parse(options.body));
    return Response.json({
      results: [{ title: '气象词典', url: publicPage, rerank_score: 3, authority: 3, date: null }],
    });
  }
  if (url === publicPage) {
    assert.deepEqual(Object.keys(options.headers), ['accept']);
    assert.equal(options.redirect, 'manual');
    pageReads.push(url);
    return new Response('<title>气象词典</title><article><p>' + webExcerpt + '</p></article>', {
      headers: { 'content-type': 'text/html;charset=utf-8' },
    });
  }
  if (url !== 'https://model.invalid/v1/chat/completions') {
    unexpected.push('model network');
    throw new Error('Unexpected network request');
  }
  const request = JSON.parse(options.body);
  calls.push(request);
  const trial = request.tools?.some((tool) => tool.function.name === 'count_text');
  const count = trial && request.tool_choice === 'auto';
  const finalMessage = request.messages.at(-1);
  const messageData =
    finalMessage.role === 'user' && finalMessage.content.startsWith('{')
      ? JSON.parse(finalMessage.content)
      : undefined;
  const debate = messageData?.question === '知足会削弱动力吗？';
  const plannedReply =
    messageData?.bounds &&
    JSON.stringify(
      debate
        ? { scope: 'current', discussion: 'reflect', queries: [] }
        : {
            scope: messageData.bounds.allowWeb ? 'current' : 'selection',
            queries: [
              messageData.bounds.allowWeb
                ? { aspect: '定义', localQuery: '大气河', webQuery: '大气河的定义' }
                : { aspect: '选段含义', localQuery: '晨光' },
            ],
          },
    );
  const second = request.messages[0].content.includes('"id":"mingbian"');
  const thought = messageData?.firstRound
    ? second
      ? '【推论】练琴的例子让我改了一点。想弹好和想赢，可能在同一天发生。'
      : '【推论】你说得对，比较也能给人动力。我想把问题缩小到，落后时你还愿意练吗？'
    : second
      ? '【假设】有些人就是享受比赛。拿掉比较，他也许真的少了一份动力。'
      : '【假设】假如练琴没有考级，你还会想把喜欢的曲子弹好吗？';
  const webSource = messageData?.evidence?.find((source) => source.kind === 'web');
  if (webSource) assert.equal(webSource.text, webExcerpt);
  const delta = count
    ? {
        tool_calls: [
          {
            index: 0,
            id: 'count-1',
            type: 'function',
            function: { name: 'count_text', arguments: JSON.stringify({ text: '读书让人保持好奇。' }) },
          },
        ],
      }
    : {
        content:
          plannedReply ??
          (debate
            ? thought
            : webSource
              ? webSource.text + '[' + webSource.number + ']'
              : finalMessage.role === 'tool'
                ? '9 个字符。'
                : '晨光透过树叶。[1]'),
      };
  const data = {
    choices: [{ delta, finish_reason: count ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
  };
  return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
};

async function check(contents) {
  assert.equal(contents.getURL(), 'reader://app/index.html');
  const prefs = contents.getLastWebPreferences();
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.contextIsolation, true);
  // A frame outside the custom reader origin must fail even with the same preload.
  const other = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: join(root, 'app/src/main/preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  try {
    await other.loadURL('about:blank');
    assert.equal(await other.webContents.executeJavaScript('typeof window.readingAssistant'), 'object');
    const denial = await other.webContents.executeJavaScript(
      'window.readingAssistant.library.list().then(() => "allowed",error=>error.message)',
    );
    assert.match(denial, /只能从阅读助理窗口/);
    const retryDenial = await other.webContents.executeJavaScript(
      'window.readingAssistant.discussion.retryIndex().then(() => "allowed",error=>error.message)',
    );
    assert.match(retryDenial, /只能从阅读助理窗口/);
  } finally {
    other.destroy();
  }
  const invoke = (fn, arg) =>
    contents.executeJavaScript(
      '(' + fn.toString() + ')(window.readingAssistant,' + JSON.stringify(arg) + ')',
    );
  assert.deepEqual(await invoke(() => [typeof globalThis.require, typeof globalThis.process]), [
    'undefined',
    'undefined',
  ]);
  assert.deepEqual((await invoke((api) => api.library.list())).items, []);
  const memory = await invoke(async (api) => {
    const doc = globalThis.document;
    doc.querySelector('#open-reflection').click();
    // The panel needs both the snapshot and the companion roster. A separate
    // snapshot IPC can resolve before the panel has rendered its form.
    const dialog = doc.querySelector('#reflection-dialog');
    const deadline = Date.now() + 8000;
    while (!dialog.open || !dialog.querySelector('#reflection-topic')) {
      if (Date.now() >= deadline) throw new Error('思想回顾表单未在规定时间内打开');
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    const state = await api.reflection.snapshot();
    const title = '一次重读给我带来了什么？';
    await api.reflection.change({ type: 'create', title, sessions: [] });
    const saved = await api.reflection.snapshot();
    const questionId = saved.questions[0].id;
    const local = await api.reflection.research({ type: 'begin', questionId });
    const paused = await api.reflection.research({
      type: 'status',
      questionId,
      revision: local.research[0].revision,
      status: 'paused',
    });
    if (
      paused.research[0].status !== 'paused' ||
      paused.research[0].editions.length ||
      paused.candidates.length
    )
      throw new Error('本机研究档案状态不符');
    const preview = await api.reflection.preview();
    const opened = dialog.open && !!dialog.querySelector('#reflection-topic');
    doc.querySelector('#reflection-close').click();
    return { opened, settings: state.settings, title: saved.questions[0].title, files: preview.files };
  });
  assert.deepEqual(memory, {
    opened: true,
    settings: { questions: false, reviews: false },
    title: '一次重读给我带来了什么？',
    files: [],
  });
  assert.equal(calls.length, 0);
  assert.equal(traceBatches.length, 0);
  assert.equal(
    await invoke((api) => api.modelExample()),
    '请调用 count_text 工具统计「读书让人保持好奇。」的字符数，再用一句话告诉我结果。',
  );
  const model = await invoke((api) => api.settings.model());
  assert.equal(model.configured, true);
  assert.equal('apiKey' in model, false);
  assert.deepEqual(await invoke((api) => api.settings.testModel()), { model: 'offline-test' });
  assert.equal(calls.length, 1);
  const trial = await invoke(async (api) => {
    const updates = [];
    const result = await api.askModel(await api.modelExample(), (update) => updates.push(update));
    return { updates, result };
  });
  assert.equal(trial.result.text, '9 个字符。', trial.result.error);
  assert.deepEqual(
    trial.updates.map((update) => update.type),
    ['tool_start', 'tool_result', 'text_delta'],
  );
  assert.equal(JSON.parse(trial.updates[1].content).characters, 9);
  assert.equal(calls.length, 3);
  // Exercise the actual import and retry controls. Only the native file picker is stubbed.
  const rejected = await invoke((api) =>
    api.discussion.retryIndex('/unexpected/path').then(
      () => 'allowed',
      (error) => error.message,
    ),
  );
  assert.match(rejected, /只能重试当前书架/);
  assert.equal(await invoke(() => globalThis.document.querySelector('#shelf-index').hidden), true);
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [join(root, 'fixture.txt')] });
  await invoke(() => {
    globalThis.document.querySelector('#import-empty').click();
    globalThis.document.querySelector('[data-import-kind="file"]').click();
    globalThis.document.querySelector('#choose-files').click();
  });
  const waitForIndex = (expected) =>
    invoke(async (api, expected) => {
      const deadline = Date.now() + 8500;
      while (Date.now() < deadline) {
        const node = globalThis.document.querySelector('[data-index-book]');
        if (node?.dataset.state === expected) {
          const { shelf } = await api.discussion.indexStatus();
          return {
            id: node.dataset.indexBook,
            status: shelf.documents[node.dataset.indexBook],
            text: node.textContent,
            summary: globalThis.document.querySelector('#shelf-index-status').textContent,
            hidden: globalThis.document.querySelector('#retry-index').hidden,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      throw new Error(
        '索引未进入预期状态 ' +
          expected +
          ' · ' +
          globalThis.document.querySelector('#shelf-index-status').textContent,
      );
    }, expected);
  const offline = await waitForIndex('offline');
  const { id } = offline;
  assert.equal(offline.hidden, false);
  assert.equal(offline.status.state, 'offline');
  assert.equal(offline.status.keywords, offline.status.total);
  assert(offline.status.total > 0);
  assert.match(offline.summary, /关键词/);
  assert.equal(embeddingBatches, 0);
  embeddingsOnline = true;
  await invoke(() => globalThis.document.querySelector('#retry-index').click());
  const ready = await waitForIndex('ready');
  assert.equal(ready.id, id);
  assert.equal(ready.status.indexed, ready.status.total);
  assert.equal(ready.hidden, true);
  assert.match(ready.text, /索引就绪/);
  assert.match(ready.summary, /1\/1/);
  assert.equal(embeddingBatches, 1);
  assert.equal((await invoke((api) => api.library.list())).items[0].id, id);
  const discussion = await invoke(
    (api, id) => api.discussion.create(id, { text: '晨光透过树叶。', start: 0, end: 7 }),
    id,
  );
  const updates = await invoke(async (api, sessionId) => {
    const updates = [];
    await api.discussion.ask(sessionId, '只解释这段选中的原文', null, (update) => updates.push(update));
    return updates;
  }, discussion.id);
  const saved = await invoke((api, id) => api.discussion.get(id), discussion.id);
  assert.equal(saved.turns[0].state, 'complete', saved.turns[0].error);
  assert.equal(saved.turns[0].speeches[0].text, '晨光透过树叶。[1]');
  assert.equal(saved.turns[0].reply, '**博远**\n\n晨光透过树叶。[1]');
  assert(updates.some((event) => event.type === 'turn' && event.turn.state === 'streaming'));
  assert(updates.some((event) => event.type === 'turn' && event.turn.state === 'complete'));
  assert.equal(calls.length, 6);
  assert.equal(JSON.parse(calls[3].messages.at(-1).content).bounds.allowWeb, false);
  assert(JSON.stringify(calls[4].messages).includes('晨光透过树叶。'));
  assert(JSON.stringify(calls[3].messages).includes('晨光透过树叶。'));
  assert(!JSON.stringify(calls).includes('不可传给模型的相邻段落'));
  assert(!JSON.stringify(calls).includes(process.env.DEEPSEEK_API_KEY));
  const { flushMetrics } = await import('../src/main/ai/observability/metrics.ts');
  await flushMetrics();
  if (process.env.READING_CHECK_TRACE === 'full') {
    assert.equal(traceBatches.length, 3);
    const runs = traceBatches.flat();
    assert(
      runs.every(
        (run) =>
          run.address === 'lrn:agents/reading-assistant/environments/local' &&
          !('session_name' in run) &&
          !('session_id' in run),
      ),
    );
    assert.deepEqual(
      runs.filter((run) => run.run_type === 'llm').map((run) => run.inputs),
      calls,
    );
    assert(runs.some((run) => run.run_type === 'tool' && run.name === 'count_text'));
    assert(
      runs.some(
        (run) => run.run_type === 'retriever' && run.outputs.documents[0]?.page_content === '晨光透过树叶。',
      ),
    );
    assert(!JSON.stringify(runs).includes('不可传给模型的相邻段落'));
    for (const key of [process.env.DEEPSEEK_API_KEY, process.env.LANGSMITH_API_KEY])
      assert(!JSON.stringify(runs).includes(key));
  } else assert.equal(traceBatches.length, 0);
  assert.deepEqual(webQueries, []);
  const ui = await invoke(async (api, bookId) => {
    const doc = globalThis.document;
    async function waitFor(read, name, timeoutMs = 8000) {
      const until = Date.now() + timeoutMs;
      do {
        const value = await read();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 30));
      } while (Date.now() < until);
      throw new Error(
        '桌面联网检查超时：' + name + ' ' + doc.querySelector('#discussion-status').textContent,
      );
    }
    doc.querySelector('[data-open-settings]').click();
    await waitFor(() => doc.querySelector('#settings-web-search-enabled').checked, '默认开关');
    doc.querySelector('#close-settings').click();
    doc.querySelector('[data-book]').click();
    await waitFor(() => !doc.querySelector('#open-discussion').disabled, '打开资料');
    doc.querySelector('#open-discussion').click();
    await waitFor(() => !doc.querySelector('#discuss-document').hidden, '讨论入口');
    doc.querySelector('#discuss-document').click();
    await waitFor(() => !doc.querySelector('#discussion-form').hidden, '整份资料讨论');
    doc.querySelector('#discussion-question').value = '请联网搜索大气河的定义';
    doc.querySelector('#discussion-form').requestSubmit();
    // Allow the 15-second search/read budget plus final generation and renderer publication.
    await waitFor(() => doc.querySelector('.discussion-sources details'), '网页引用', 25000);
    const persisted = await waitFor(async () => {
      const list = await api.discussion.list(bookId);
      const record = list.find((session) => session.anchor.scope === 'document');
      if (!record) return;
      const turn = (await api.discussion.get(record.id)).turns.at(-1);
      return turn?.state === 'complete' && turn;
    }, '最终轮次落盘');
    const citation = doc.querySelector('.discussion-sources details');
    citation.querySelector('summary').click();
    if (!citation.open) throw new Error('引用未展开');
    citation.querySelector('button').click();
    return {
      persisted,
      title: citation.querySelector('summary').textContent,
      excerpt: citation.querySelector('blockquote').textContent,
      url: citation.querySelector('p').textContent,
    };
  }, id);
  const used = ui.persisted.sources.find((source) => source.kind === 'web');
  assert.equal(used.text, webExcerpt);
  assert.equal(used.url, publicPage);
  assert.equal(await originalPage.promise, publicPage);
  assert.equal(ui.persisted.speeches[0].text, webExcerpt + '[' + used.number + ']');
  assert.equal(ui.persisted.reply, '**博远**\n\n' + webExcerpt + '[' + used.number + ']');
  assert.match(ui.title, /公开网页/);
  assert.equal(ui.excerpt, webExcerpt);
  assert.ok(ui.url.includes(publicPage));
  assert.deepEqual(webQueries, [{ query: '大气河的定义', count: 5, need_content: false }]);
  const plans = calls.flatMap((request) => {
    const content = request.messages.at(-1).content;
    if (typeof content !== 'string' || !content.startsWith('{')) return [];
    const input = JSON.parse(content);
    return input.bounds ? [input.bounds.allowWeb] : [];
  });
  assert.deepEqual(plans, [false, true]);
  assert.deepEqual(pageReads, [publicPage]);
  const start = calls.length;
  const debate = await invoke(async (api, id) => {
    const doc = globalThis.document;
    const end = Date.now() + 15000;
    const wait = async (read) => {
      while (Date.now() < end) {
        const value = await read();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      throw new Error('L4 未完成 ' + doc.querySelector('#discussion-status').textContent);
    };
    await wait(() => !doc.querySelector('#companion-add').disabled);
    const selected = doc.querySelector('#companion-switch').textContent;
    doc.querySelector('#companion-add').click();
    doc.querySelector('[data-partner-id="mingbian"]').click();
    doc.querySelector('#companion-exchange').click();
    const budget = doc.querySelector('#companion-budget').textContent;
    doc.querySelector('#discussion-question').value = '知足会削弱动力吗？';
    doc.querySelector('#discussion-form').requestSubmit();
    const record = (await api.discussion.list(id)).find((session) => session.anchor.scope === 'document');
    const turn = await wait(async () => {
      const saved = (await api.discussion.get(record.id)).turns;
      if (saved.length === 2 && saved[1].state !== 'streaming') return saved[1];
    });
    await wait(() => !doc.querySelector('#companion-add').disabled);
    return { turn, budget, selected, count: doc.querySelectorAll('.companion-speech').length };
  }, id);
  assert.match(debate.selected, /博远/);
  assert.match(debate.budget, /4/);
  assert.equal(debate.turn.state, 'complete', debate.turn.error);
  assert.equal(debate.count, 5);
  assert.deepEqual(
    debate.turn.speeches.map((s) => [s.name, s.phase, s.state]),
    [
      ['博远', 'first', 'complete'],
      ['明辨', 'first', 'complete'],
      ['博远', 'response', 'complete'],
      ['明辨', 'response', 'complete'],
    ],
  );
  const discussionCalls = calls
    .slice(start)
    .filter((item) => item.messages[0].content.includes('这次标注讨论中的一位阅读伙伴'));
  assert.equal(discussionCalls.length, 4);
  assert.deepEqual(
    discussionCalls.map((call) => JSON.parse(call.messages.at(-1).content).firstRound?.length ?? 0),
    [0, 0, 2, 2],
  );
  const speeches = debate.turn.speeches;
  assert.equal(speeches[2].replyTo, speeches[1].id);
  assert.equal(speeches[3].replyTo, speeches[0].id);
  assert.equal(new Set(speeches.map((s) => s.text)).size, 4);
  for (const call of discussionCalls.slice(2)) {
    const { firstRound } = JSON.parse(call.messages.at(-1).content);
    assert.deepEqual(
      firstRound.map((s) => s.text),
      speeches.slice(0, 2).map((s) => s.text),
    );
  }
  assert.equal(webQueries.length, 1);
  assert.deepEqual(pageReads, [publicPage]);
  await flushMetrics();
  if (process.env.READING_CHECK_TRACE === 'full') {
    const llms = traceBatches
      .flat()
      .filter((run) => run.run_type === 'llm')
      .map((run) => run.inputs);
    assert.deepEqual(llms, calls);
  } else assert.equal(traceBatches.length, 0);
  dialog.showOpenDialog = async (_window, options) => {
    assert(options.filters[0].extensions.includes('epub'));
    return { canceled: false, filePaths: [join(root, 'fixture.epub')] };
  };
  const epub = await invoke(async (api) => {
    const find = (selector) => globalThis.document.querySelector(selector);
    async function waitFor(condition) {
      const deadline = Date.now() + 5000;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error('EPUB 界面未就绪');
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }
    find('#back-to-shelf').click();
    await waitFor(() => !find('#shelf-home').hidden);
    find('[data-import]').click();
    find('[data-import-kind="file"]').click();
    find('#choose-files').click();
    await waitFor(() => globalThis.document.querySelectorAll('[data-book]').length === 2);
    find('[data-filter="epub"]').click();
    const card = find('[data-book]');
    const id = card.dataset.book;
    card.click();
    await waitFor(() => find('.source-epub img')?.complete && !find('#open-discussion').disabled);
    const { body } = await api.library.get(id);
    const range = globalThis.document.createRange();
    range.selectNodeContents(find('.source-epub p'));
    globalThis.getSelection().removeAllRanges();
    globalThis.getSelection().addRange(range);
    await waitFor(() => !find('#selection-actions').hidden);
    find('#highlight-selection').click();
    await waitFor(() => find('#discussion-marks button[aria-label*="银杏叶"]'));
    const [{ anchor }] = await api.discussion.list(id);
    const select = find('#chapter-select');
    select.selectedIndex = 2;
    select.dispatchEvent(new globalThis.Event('change'));
    return {
      title: find('#document-title').textContent,
      chapters: Array.from(select.options, (option) => option.textContent),
      same: find('.source-epub').textContent === body.text,
      image: find('.source-epub img').naturalWidth,
      anchored: find('[data-reader-anchor="reading-heading-1"]').textContent.trim(),
      scrolled: find('#reading-pane').scrollTop > 0,
      marked: anchor.highlighted && body.text.slice(anchor.start, anchor.end),
    };
  });
  assert.deepEqual(epub, {
    title: '林间小径',
    chapters: ['目录', '清晨', '黄昏'],
    same: true,
    image: 1,
    anchored: '黄昏',
    scrolled: true,
    marked: '一片银杏叶。',
  });
  assert.deepEqual(unexpected, []);
  // The normal will-quit hook must drain metrics and terminate the app unaided.
  app.once('quit', () =>
    console.log('ELECTRON_SMOKE_OK', {
      calls: calls.length,
      updates: updates.length,
      traces: traceBatches.length,
      webSearches: webQueries.length,
      pagesRead: pageReads.length,
    }),
  );
  setTimeout(() => fail(new Error('Electron did not quit after completing the smoke checks')), 6000);
}

function fail(error) {
  console.error(error);
  app.exit(1);
}
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
app.once('browser-window-created', (_event, window) => {
  const contents = window.webContents;
  contents.once('did-fail-load', (_event, code) => fail(new Error('Electron load failed ' + code)));
  contents.once('preload-error', (_event, _path, error) => fail(error));
  contents.once('did-finish-load', () => check(contents).then(() => app.quit(), fail));
});
await import(pathToFileURL(join(root, 'app', process.env.READING_ENTRY)).href);
