import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, session, shell } from 'electron';
import { checkCompanionWindow } from './fixtures/companion-window.js';
import { checkWritingWindow } from './fixtures/writing-window.js';
import { checkReaderSpreads } from './fixtures/reader-spreads.js';
import { checkQualityWindow } from './fixtures/quality-window.js';
import { parseQualityLog } from '../src/main/application/quality-log.ts';

const root = process.env.READING_CHECK_ROOT;
assert(root && realpathSync(join(root, 'app')) === realpathSync(app.getAppPath()));
for (const key of ['home', 'desktop', 'appData', 'userData', 'sessionData', 'crashDumps', 'logs', 'temp']) {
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
const webAnswer = '大气河是大气中狭长的水汽输送带，可以输送大量水汽。';
const webOnly = '未写入答复的测站代号为甲三。';
const webExcerpt = webAnswer + webOnly;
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
    ['user', 'tool'].includes(finalMessage.role) && finalMessage.content.startsWith('{')
      ? JSON.parse(finalMessage.content)
      : undefined;
  const question = messageData?.question;
  if (question === '连接出错时怎么处理？') return new Response(null, { status: 503 });
  const web = question === '请联网搜索大气河的定义';
  if (web) assert(request.tools.some((tool) => tool.function.name === 'webSearch'));
  const webSource = messageData?.evidence?.find((source) => source.kind === 'web');
  if (webSource) assert.equal(webSource.text, webExcerpt);
  const second = messageData?.speaker?.id === 'mingbian';
  const thought = messageData?.firstRound?.length
    ? second
      ? '练琴的例子让我改了一点。想弹好和想赢，可能在同一天发生。'
      : '你说得对，比较也能给人动力。我想把问题缩小到，落后时你还愿意练吗？'
    : second
      ? '有些人就是享受比赛。拿掉比较，他也许真的少了一份动力。'
      : '假如练琴没有考级，你还会想把喜欢的曲子弹好吗？';
  const byQuestion = new Map([
    ['我想写一封等不到的回信。', '你在等谁的回信？'],
    ['从邮箱写起。', '信箱空着。'],
    ['换成一个动作。', '我又开了一遍信箱'],
    ['知足会削弱动力吗？', thought],
    [
      '换个角度，你怎么看？',
      '我认为这幅画面有动静之分。\n\n如果树叶挡住一部分光，明暗就有了层次。资料也提到了颜色变化 [1]。',
    ],
    ['只看这段，你怎么看？', '我觉得这句话把注意力放在光经过的地方。'],
    ['仅仅重复标题有用吗？你怎么看？', '一项杜撰的调查。[99]'],
    ['仅根据这处划线，说说你的想法。', '我喜欢留白，光会让人想到叶子的缝隙。'],
    [
      '只看选段，先核对晨光经过哪里，再评价这个写法。',
      '没有引用的转述。\n\n我更喜欢这个动词，因为它让光有了方向。',
    ],
  ]);
  const delta =
    count || web
      ? {
          tool_calls: [
            {
              index: 0,
              id: web ? 'web-1' : 'count-1',
              type: 'function',
              function: web
                ? { name: 'webSearch', arguments: JSON.stringify({ query: '大气河的定义' }) }
                : { name: 'count_text', arguments: JSON.stringify({ text: '读书让人保持好奇。' }) },
            },
          ],
        }
      : {
          content: messageData?.shared
            ? 'READY'
            : webSource
              ? webAnswer + '[' + webSource.number + ']'
              : finalMessage.role === 'tool'
                ? '9 个字符。'
                : (byQuestion.get(question) ?? '晨光透过树叶。[1]'),
        };
  const data = {
    choices: [{ delta, finish_reason: count || web ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
  };
  const stream = [];
  if (question === '只解释这段选中的原文') {
    stream.push({ choices: [{ delta: { content: '晨光' } }] });
    delta.content = '透过树叶。[1]';
  }
  stream.push(data);
  return new Response(
    stream.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
    {
      headers: { 'Content-Type': 'text/event-stream' },
    },
  );
};

// 由 invoke 在隔离的 Mac 窗口中运行，按系统实际预留的区域检查，不假定红黄绿按钮的尺寸。
async function checkToolbar(_api, selector) {
  const doc = globalThis.document;
  const bar = doc.querySelector(selector);
  await new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
  const area = globalThis.navigator.windowControlsOverlay.getTitlebarAreaRect();
  const bounds = bar.getBoundingClientRect();
  const region = (node) => globalThis.getComputedStyle(node).getPropertyValue('-webkit-app-region');
  if (!area.left || !area.height || bounds.top || bounds.height !== area.height || region(bar) !== 'drag')
    throw Error('顶栏没有与 Mac 窗口按钮合并或不可拖动 ' + selector);
  if (selector === '.home-toolbar') {
    const title = bar.querySelector('.app-title');
    const rect = title.getBoundingClientRect();
    if (
      title.innerText.trim() !== '阅读助理' ||
      rect.left < area.left ||
      rect.right > bar.querySelector('.reader-actions').getBoundingClientRect().left
    )
      throw Error('书架标题重复或与工具重叠');
  }
  if (selector === '.reader-toolbar') {
    const title = bar.querySelector('.reader-context').getBoundingClientRect();
    const tools = bar.querySelector('.reader-tools').getBoundingClientRect();
    if (title.width && title.right > tools.left) throw Error('资料标题被目录或工具遮挡');
  }
  for (const node of bar.querySelectorAll('button, input, select')) {
    const box = node.getBoundingClientRect();
    if (!box.width) continue;
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    if (
      box.left < area.left ||
      box.right > area.right ||
      Math.abs(y - area.height / 2) > 1 ||
      region(node) !== 'no-drag' ||
      !node.contains(doc.elementFromPoint(x, y))
    )
      throw Error('顶栏操作未对齐或不可点击 ' + (node.id || node.textContent));
  }
}

// 在真实 Chromium 中按字符的绘制位置复原每一幅。仅核对页码会漏掉空栏、重排漏字和重复页。
async function checkSpread(_api, scene) {
  const doc = globalThis.document;
  const view = doc.querySelector('#' + scene + '-view');
  const find = (selector) => view.querySelector(selector);
  const frame = () => new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
  async function until(condition) {
    const deadline = Date.now() + 3000;
    while (!condition()) {
      if (Date.now() >= deadline) {
        const { columns, pages } = state() ?? {};
        throw Error(
          scene + ' 等待翻页超时 ' + condition + JSON.stringify({ focus: doc.hasFocus(), columns, pages }),
        );
      }
      await frame();
    }
    await frame();
  }
  const state = () => find('.spread-paper')?.dataset;
  await until(() => doc.hasFocus() && state()?.columns === '2' && Number(state().pages) > 2);
  const seek = find('.spread-seek');
  const pages = Number(state().pages);
  if (Number(seek.max) !== Math.ceil(pages / 2) - 1) throw Error('页数与进度条不一致');
  const reduced = globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (find('.spread-effect').dataset.effect !== (reduced ? 'none' : 'slide'))
    throw Error('默认应为滑动翻页，开启减弱动态效果时无动效');
  const prose = find(scene === 'reader' ? '#document-body' : '#writing-prose');
  const walker = doc.createTreeWalker(prose, globalThis.NodeFilter.SHOW_TEXT);
  const chars = [];
  while (walker.nextNode()) {
    const text = walker.currentNode;
    for (let i = 0; i < text.length; i++) if (/\S/u.test(text.data[i])) chars.push([text, i]);
  }
  const range = doc.createRange();
  function visible() {
    const paper = find('.spread-paper').getBoundingClientRect();
    const columns = [[], []];
    for (const [index, [node, offset]] of chars.entries()) {
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      const center = rect.left + rect.width / 2;
      if (center < paper.left || center >= paper.right) continue;
      if (!rect.width || rect.top < paper.top - 1 || rect.bottom > paper.bottom + 1)
        throw Error(scene + ' 正文裁切 ' + index);
      columns[Number(center >= paper.left + paper.width / 2)].push(index);
    }
    return columns;
  }
  const jump = async (start) => {
    seek.value = start / 2;
    seek.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
    await until(() => Number(state().start) === start);
  };
  globalThis.getSelection().removeAllRanges();
  let seen = 0;
  for (let start = 0; start < pages; start += 2) {
    await jump(start);
    const [left, right] = visible();
    const hasRightPage = start + 1 < pages;
    if (!left.length || Boolean(right.length) !== hasRightPage)
      throw Error(scene + ' 缺页或多出一页 ' + start);
    for (const index of [...left, ...right]) {
      if (index !== seen++) throw Error(scene + ' 分栏文字有遗漏或重复 ' + index);
    }
  }
  if (seen !== chars.length || !find('.spread-next').disabled) throw Error('末幅缺字或仍可翻页');
  await jump(0);
  if (!find('.spread-prev').disabled) throw Error('首页可以越界');
  const first = visible()[0][0];
  if (!reduced) {
    const paper = find('.spread-paper');
    const viewport = find('.spread-viewport');
    const bounds = paper.getBoundingClientRect();
    const drag = (type, fraction) =>
      paper.dispatchEvent(
        new globalThis.PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse',
          pointerId: 7,
          isPrimary: true,
          clientX: bounds.right - 4 - fraction * bounds.width,
          clientY: bounds.top + 60,
        }),
      );
    const animations = () =>
      viewport.getAnimations({ subtree: true }).filter((a) => a.animationName?.startsWith('slide-'));
    if (globalThis.getComputedStyle(paper, '::after').content !== 'none') throw Error('滑动模式仍有固定书脊');
    drag('pointerdown', 0);
    drag('pointermove', 0.38);
    await until(() => animations().length === 2);
    if (
      animations().some((a) => Math.abs(a.currentTime - 380) > 2) ||
      paper.querySelectorAll('.spread-flow').length !== 1 ||
      state().start !== '0'
    )
      throw Error('滑动中途位置、正文副本或页码不符');
    drag('pointercancel', 0.38);
    await until(() => !find('.spread-moving') && !animations().length);
    if (state().start !== '0' || visible()[0][0] !== first) throw Error('取消滑动后正文位置错误');
    const choose = async (effect) => {
      find('.spread-effect').click();
      await until(() => find('.spread-menu:popover-open'));
      find('.spread-menu:popover-open [data-effect="' + effect + '"]').click();
      await until(
        () =>
          doc.hasFocus() &&
          !find('.spread-menu:popover-open') &&
          find('.spread-effect').dataset.effect === effect,
      );
    };
    await choose('turn');
    drag('pointerdown', 0);
    drag('pointermove', 0.35);
    if (!find('.spread-leaf') || globalThis.getComputedStyle(paper, '::after').content === 'none')
      throw Error('纸页翻转缺少纸张或书脊');
    drag('pointercancel', 0.35);
    await until(() => !find('.spread-moving'));
    await choose('none');
    await until(() => doc.hasFocus() && find('.spread-effect').dataset.effect === 'none');
    find('.spread-next').click();
    if (find('.spread-moving') || state().start !== '2') throw Error('无动效未立即完成');
    find('.spread-prev').click();
    await choose('slide');
  }
  find('.spread-next').click();
  if (Boolean(find('.spread-moving')) === reduced) throw Error(scene + ' 动效与系统设置不符');
  await until(() => state().start === '2' && !visible()[0].includes(first));
  const reading = visible()[0][0];
  find('.spread-layout').click();
  await until(() => state().columns === '1' && visible().flat().includes(reading));
  find('.spread-layout').click();
  await until(() => state().columns === '2' && Number(state().pages) === pages && state().start === '2');
  // 字号改变时，即使右页的选句被挤到下一幅，也要继续看得到它。
  const selected = visible().flat().at(-1);
  const [node, offset] = chars[selected];
  const selection = doc.createRange();
  selection.setStart(node, offset);
  selection.setEnd(node, offset + 1);
  globalThis.getSelection().addRange(selection);
  find('.spread-type').click();
  await until(() => find('.spread-menu:popover-open'));
  find('.spread-menu [aria-label="放大字号"]').click();
  if (find('.spread-option output').textContent !== '21 px') throw Error(scene + ' 字号未生效');
  await until(() => visible().flat().includes(selected));
  if (globalThis.getSelection().isCollapsed) throw Error(scene + ' 重排时丢失选文');
  find('.spread-menu [aria-label="缩小字号"]').click();
  find('.spread-menu:popover-open').hidePopover();
  globalThis.getSelection().removeAllRanges();
  await until(() => doc.hasFocus() && state().start === '2' && Number(state().pages) === pages);
  find('.spread-prev').click();
  if (!reduced)
    await until(() =>
      find('.slide-backward')
        ?.getAnimations({ subtree: true })
        .some((a) => a.animationName === 'slide-sheet' && a.currentTime > 0 && a.currentTime < 1000),
    );
  await until(() => state().start === '0' && visible()[0][0] === first);
  return { scene, pages, characters: seen };
}

async function check(contents) {
  assert.equal(contents.getURL(), 'reader://app/index.html');
  // 选区标记在动画帧中绘制，自动验收窗口被遮挡时也需要继续渲染。
  contents.setBackgroundThrottling(false);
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
    assert.match(
      await other.webContents.executeJavaScript(
        'window.readingAssistant.library.cover("x").then(() => "allowed",error=>error.message)',
      ),
      /只能从阅读助理窗口/,
    );
    const denial = await other.webContents.executeJavaScript(
      'window.readingAssistant.library.list().then(() => "allowed",error=>error.message)',
    );
    assert.match(denial, /只能从阅读助理窗口/);
    assert.match(
      await other.webContents.executeJavaScript(
        'window.readingAssistant.writing.list().then(() => "allowed",error=>error.message)',
      ),
      /只能从阅读助理窗口/,
    );
    for (const operation of ['retryIndex', 'resolveCitation']) {
      const denied = await other.webContents.executeJavaScript(
        'window.readingAssistant.discussion.' + operation + '().then(() => "allowed",error=>error.message)',
      );
      assert.match(denied, /只能从阅读助理窗口/);
    }
    for (const operation of [
      'getCompanion',
      'createCompanion',
      'updateCompanion',
      'restoreCompanion',
      'saveCompanions',
      'vault',
    ]) {
      const denied = await other.webContents.executeJavaScript(
        'window.readingAssistant.settings.' + operation + '({}).then(() => "allowed",error=>error.message)',
      );
      assert.match(denied, /只能从阅读助理窗口/);
    }
    for (const operation of ['read', 'change']) {
      const denied = await other.webContents.executeJavaScript(
        'window.readingAssistant.quality.' + operation + '({}).then(() => "allowed",error=>error.message)',
      );
      assert.match(denied, /只能从阅读助理窗口/);
    }
  } finally {
    other.destroy();
  }
  const invoke = (fn, arg) => {
    if (fn === checkSpread) {
      // The real page turn handler ignores clicks while the reader is unfocused.
      if (process.platform === 'darwin') app.focus();
      window.focus();
      contents.focus();
    }
    return contents.executeJavaScript(
      '(' + fn.toString() + ')(window.readingAssistant,' + JSON.stringify(arg) + ')',
    );
  };
  assert.deepEqual(await invoke(() => [typeof globalThis.require, typeof globalThis.process]), [
    'undefined',
    'undefined',
  ]);
  assert.deepEqual((await invoke((api) => api.library.list())).items, []);
  if (process.env.READING_CHECK_RAG_LOAD) {
    const { measureWindow } = await import('./fixtures/rag-electron-window.js');
    embeddingsOnline = true;
    await measureWindow({ root, invoke, dialog });
    assert.equal(calls.length + traceBatches.length + webQueries.length + pageReads.length, 0);
    assert.deepEqual(unexpected, []);
    assert(embeddingBatches > 0);
    app.once('quit', () => console.log('ELECTRON_RAG_OK', { embeddingBatches }));
    return;
  }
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
            cardVisible: node.getClientRects().length > 0,
            panelVisible: globalThis.document.querySelector('#shelf-index').getClientRects().length > 0,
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
  assert.equal(offline.panelVisible, true);
  assert.equal(offline.cardVisible, false);
  assert.equal(offline.status.state, 'offline');
  assert.equal(offline.status.keywords, offline.status.total);
  assert(offline.status.total > 0);
  assert.match(offline.summary, /关键词/);
  assert.equal(embeddingBatches, 0);
  embeddingsOnline = true;
  await invoke(() => globalThis.document.querySelector('#retry-index').click());
  const ready = await waitForIndex('ready');
  if (process.platform === 'darwin') {
    const host = BrowserWindow.fromWebContents(contents);
    const original = host.getSize();
    try {
      await invoke(checkToolbar, '.home-toolbar');
      host.setSize(640, 460);
      await invoke(checkToolbar, '.home-toolbar');
    } finally {
      host.setSize(...original);
    }
  }
  // 所有封面和图标均需经过生产 reader 协议的白名单并能在沙箱内解码。
  const images = ['icons', 'covers'].flatMap((folder) =>
    readdirSync(join(root, 'app/src/renderer/assets', folder))
      .filter((name) => name.endsWith('.svg'))
      .map((name) => './assets/' + folder + '/' + name),
  );
  assert.equal(images.filter((path) => path.includes('/covers/')).length, 36);
  await invoke(
    async (_api, paths) => {
      await Promise.all(
        paths.map(async (path) => {
          const image = new globalThis.Image();
          image.src = path;
          await image.decode();
          if (!image.naturalWidth) throw Error('未能读取界面图形 ' + path);
        }),
      );
    },
    [...images, './assets/book.svg', './assets/ink.svg'],
  );
  assert.equal(ready.id, id);
  assert.equal(ready.status.indexed, ready.status.total);
  assert.equal(ready.hidden, true);
  assert.equal(ready.status.state, 'ready');
  assert.equal(ready.status.keywords, ready.status.total);
  assert.equal(ready.cardVisible, false);
  assert.equal(ready.panelVisible, false);
  assert.equal(ready.text, '');
  assert.equal(ready.summary, '');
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
  assert.equal(saved.turns[0].agentVersion, 1);
  assert(
    updates.some(
      (event) =>
        event.type === 'turn' && event.turn.state === 'streaming' && event.turn.speeches[0].text === '晨光',
    ),
  );
  assert.equal(calls.length, 4);
  assert.equal(JSON.parse(calls[3].messages.at(-1).content).question, '只解释这段选中的原文');
  assert(!calls[3].tools.some((tool) => tool.function.name === 'webSearch'));
  assert(!updates.some((event) => event.type === 'progress' && event.message.includes('查阅')));
  assert(JSON.stringify(calls[3].messages).includes('晨光透过树叶。'));
  const guard = await invoke(
    async (api, { id, turn }) => {
      const obsolete = 'respondPermission' in api.discussion || 'saveVault' in api.settings;
      const source = await api.discussion.resolveCitation(id, turn.id, turn.speeches[0].id, 1);
      const forged = await api.discussion.resolveCitation(id, turn.id, turn.id, 1);
      return { obsolete, source, forged };
    },
    { id: discussion.id, turn: saved.turns[0] },
  );
  assert.equal(guard.obsolete, false);
  assert.equal(guard.source.text, '晨光透过树叶。');
  assert.equal(guard.forged, null);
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
    assert.equal(runs.filter((run) => run.run_type === 'retriever').length, 0);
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
    await waitFor(() => !doc.querySelector('#settings-manage-companions').disabled, '伙伴管理');
    await waitFor(() => !doc.querySelector('#settings-check-vault').disabled, '索引状态');
    const partners = doc.querySelector('#settings-companions-form');
    const vault = doc.querySelector('#settings-vault-section');
    if (
      partners.querySelector('input') ||
      vault.querySelector('input') ||
      doc.querySelector('#settings-save-vault')
    )
      throw Error('普通阅读仍显示分项开关或保存范围');
    if (
      !partners.querySelector('#settings-default-companion').value ||
      !vault.querySelector('#settings-vault-status').textContent
    )
      throw Error('未载入默认伙伴或索引状态');
    if (!/过往讨论原话.*所选模型.*别查知识库.*别翻以前的讨论/su.test(vault.textContent))
      throw Error('缺少个人知识库查阅说明或限制示例');
    for (const section of [partners, vault]) {
      doc.querySelector('[data-section="' + section.id + '"]').click();
      if (doc.activeElement !== section.querySelector('h3') || section.scrollWidth > section.clientWidth + 1)
        throw Error('设置章节定位或宽度异常 ' + section.id);
    }
    doc.querySelector('#close-settings').click();
    doc.querySelector('[data-book]').click();
    await waitFor(() => !doc.querySelector('#open-discussion').disabled, '打开资料');
    await waitFor(
      () => doc.querySelector('#reading-pane .spread-paper')?.dataset.columns === '2',
      'TXT 双页',
    );
    const txt = doc.querySelector('#reading-pane .spread-paper');
    if (
      txt.dataset.start !== '0' ||
      txt.dataset.pages !== '1' ||
      !doc.querySelector('#reading-pane .spread-next').disabled
    )
      throw Error('短 TXT 不应虚报第二页');
    doc.querySelector('#open-discussion').click();
    await waitFor(() => !doc.querySelector('#discuss-document').hidden, '讨论入口');
    doc.querySelector('#discuss-document').click();
    await waitFor(() => !doc.querySelector('#discussion-form').hidden, '整份资料讨论');
    const quality = doc.querySelector('#quality-mode');
    if (!quality.getClientRects().length || !quality.disabled)
      throw new Error('空全文讨论应显示等待中的标注开关');
    doc.querySelector('#discussion-question').value = '请联网搜索大气河的定义';
    doc.querySelector('#discussion-form').requestSubmit();
    // Allow the 15-second search/read budget plus final generation and renderer publication.
    await waitFor(() => doc.querySelector('.discussion-reply .discussion-citation'), '网页引用', 25000);
    const persisted = await waitFor(async () => {
      const list = await api.discussion.list(bookId);
      const record = list.find((session) => session.anchor.scope === 'document');
      if (!record) return;
      const turn = (await api.discussion.get(record.id)).turns.at(-1);
      return turn?.state === 'complete' && turn;
    }, '最终轮次落盘');
    await waitFor(() => !doc.querySelector('#companion-add').disabled, '界面已完成');
    if (doc.querySelector('.discussion-sources')) throw new Error('尚未点击就展示了资料清单');
    doc.querySelector('.discussion-reply .discussion-citation').click();
    const citation = await waitFor(() => doc.querySelector('.discussion-sources details'), '网页摘录');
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
  assert.equal(ui.persisted.speeches[0].text, webAnswer + '[' + used.number + ']');
  assert.equal(ui.persisted.reply, '**博远**\n\n' + webAnswer + '[' + used.number + ']');
  assert.match(ui.title, /公开网页/);
  assert.equal(ui.excerpt, webExcerpt);
  assert.ok(ui.url.includes(publicPage));
  assert.deepEqual(webQueries, [{ query: '大气河的定义', count: 5, need_content: false }]);
  assert.equal(calls.length, 6);
  assert.equal(calls[4].messages.at(-1).role, 'user');
  assert.equal(calls[5].messages.at(-1).role, 'tool');
  assert.equal(calls[5].messages.at(-1).tool_call_id, 'web-1');
  assert.equal(JSON.parse(calls[5].messages.at(-1).content).evidence[0].text, webExcerpt);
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
    if (doc.querySelector('.discussion-recall, .work-permission'))
      throw Error('普通讨论不应弹出回看或工作笔记确认');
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
  const shared = calls.slice(start).filter((item) => JSON.parse(item.messages.at(-1).content).shared);
  assert.deepEqual(
    shared.map((item) => JSON.parse(item.messages.at(-1).content).firstRound?.length ?? 0),
    [0, 2],
  );
  const discussionCalls = calls
    .slice(start)
    .filter((item) => !JSON.parse(item.messages.at(-1).content).shared);
  assert(
    discussionCalls.every((item) =>
      item.messages[0].content.includes('你是「阅读助理」应用中的一位阅读伙伴'),
    ),
  );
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
    assert.deepEqual(
      llms,
      calls.map((request, index) => (index < 5 ? request : {})),
    );
    assert(!JSON.stringify(traceBatches).includes(webOnly));
  } else assert.equal(traceBatches.length, 0);
  const owner = { document: id, session: discussion.id };
  const marker = '仅本机标注质量检查044';
  const counts = [calls.length, webQueries.length, traceBatches.length];
  await invoke(() => {
    const doc = globalThis.document;
    const panel = doc.querySelector('#discussion-panel');
    const toggle = panel.querySelector('.discussion-size');
    const list = doc.querySelector('#discussion-messages');
    const width = panel.offsetWidth;
    const before = list.clientWidth;
    toggle.click();
    if (
      width >= globalThis.innerWidth ||
      panel.offsetWidth !== globalThis.innerWidth ||
      list.clientWidth <= before ||
      list.scrollWidth > list.clientWidth ||
      list.scrollHeight - list.scrollTop - list.clientHeight > 2
    )
      throw Error('展开全文讨论后应占满工作区，保留末尾的回复');
    toggle.dispatchEvent(new globalThis.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    if (panel.hidden || panel.offsetWidth !== width) throw Error('Esc 应先折叠到侧栏');
  });
  const result = await invoke(checkQualityWindow, { owner, marker });
  assert.deepEqual(result.labels, ['有帮助', '没帮上']);
  assert.equal(result.draft, '还想问的下一句');
  assert(result.hidden && result.preview.includes(marker));
  assert(!result.preview.includes('晨光') && !result.preview.includes('只解释这段'));
  const window = BrowserWindow.fromWebContents(contents);
  const size = window.getSize();
  window.setSize(640, 460);
  try {
    if (process.platform === 'darwin') await invoke(checkToolbar, '.reader-toolbar');
    assert.match(await invoke(checkQualityWindow, { owner, marker, compact: true }), /没帮上/);
  } finally {
    window.setSize(...size);
  }
  assert.deepEqual(await invoke((api, session) => api.discussion.get(session), discussion.id), saved);
  await flushMetrics();
  assert.deepEqual([calls.length, webQueries.length, traceBatches.length], counts);
  assert.equal(await invoke((api) => api.setDiscussionContentEnabled(true)), true);
  const continued = await invoke(
    (api, session) => api.discussion.ask(session, '这句话在说什么？', null, () => {}),
    discussion.id,
  );
  assert.equal(continued.turns.at(-1).state, 'complete');
  assert.equal(await invoke((api) => api.setDiscussionContentEnabled(false)), false);
  await invoke(async () => {
    const find = (selector) => globalThis.document.querySelector(selector);
    const until = async (ready) => {
      const deadline = Date.now() + 3000;
      while (!ready()) {
        if (Date.now() > deadline) throw Error('问答追踪未显示 ' + ready);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    find('[data-open-traces]').click();
    await until(() => find('#trace-detail .trace-step-model button[aria-haspopup="dialog"]'));
    find('#trace-detail .trace-step-model button[aria-haspopup="dialog"]').click();
    await until(() => find('#trace-model-content').textContent.includes('这句话在说什么？'));
    find('[data-trace-content="response"]').click();
    await until(() => find('#trace-model-content').textContent.includes('晨光透过树叶。'));
    find('#trace-model-close').click();
    find('#trace-close').click();
  });
  console.log('MODEL_DETAILS_079_OK');
  assert(calls.length > counts[0]);
  await flushMetrics();
  assert(!JSON.stringify({ calls, webQueries, traceBatches, continued }).includes(marker));
  const after = await invoke((api, owner) => api.quality.read(owner), owner);
  assert.deepEqual(after.entries.find((item) => item.target === 'all').scope, { round: 1, replies: 1 });
  const log = readFileSync(join(root, 'userData', 'discussion-quality.jsonl'), 'utf8');
  assert.doesNotMatch(log, /晨光|只解释这段|这句话在说什么|还想问的下一句/u);
  const feedback = parseQualityLog(log);
  assert.equal(feedback.length, 2);
  assert(feedback.every((row) => row.session === owner.session && row.document === owner.document));
  assert.equal(feedback.find((row) => row.target !== 'all').note, marker);
  const whole = feedback.find((row) => row.target === 'all');
  assert.equal(whole.rating, '没帮上');
  assert.deepEqual(whole.range, [feedback.find((row) => row.target !== 'all').target]);
  const traffic = () => [calls.length, webQueries.length, traceBatches.length];
  const beforeEditing = traffic();
  async function capture(name) {
    if (!process.env.READING_CHECK_COMPANIONS) return;
    await contents.executeJavaScript(
      'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))',
    );
    writeFileSync(join(root, name + '.png'), (await contents.capturePage()).toPNG());
  }
  assert.deepEqual(await invoke(checkCompanionWindow, 'create'), [7, '望舒', false, false]);
  await capture('editor');
  assert.equal(await invoke(checkCompanionWindow, 'preview'), '原文写明的事');
  await capture('preview');
  window.setSize(640, 460);
  try {
    assert.equal(await invoke(checkCompanionWindow, 'compact'), true);
    await capture('compact');
  } finally {
    window.setSize(...size);
  }
  assert.deepEqual(await invoke(checkCompanionWindow, 'finish'), ['望舒', '还想问的下一句']);
  await flushMetrics();
  assert.deepEqual(traffic(), beforeEditing);
  const edited = await invoke(
    (api, session) => api.discussion.ask(session, '知足会削弱动力吗？', null, () => {}),
    discussion.id,
  );
  const reply = edited.turns.at(-1);
  assert.equal(reply.state, 'complete', reply.error);
  assert.equal(reply.speeches[0].name, '望舒');
  assert.doesNotMatch(JSON.stringify(edited), /读到沉默时/);
  const requests = calls.slice(beforeEditing[0]);
  assert.equal(requests.length, 1);
  assert.match(requests[0].messages[0].content, /读到沉默时/);
  await flushMetrics();
  if (process.env.READING_CHECK_TRACE === 'full') {
    const models = traceBatches
      .slice(beforeEditing[2])
      .flat()
      .filter((run) => run.run_type === 'llm');
    assert.deepEqual(
      models.map((run) => run.inputs),
      [{}],
    );
    assert.doesNotMatch(JSON.stringify(traceBatches.slice(beforeEditing[2])), /读到沉默时/);
  } else assert.equal(traceBatches.length, 0);
  assert.deepEqual(webQueries.length, beforeEditing[1]);
  const deliveryStart = calls.length;
  const delivery = await invoke(async (api, session) => {
    const visible = [];
    for (const q of [
      '换个角度，你怎么看？',
      '只看这段，你怎么看？',
      '仅仅重复标题有用吗？你怎么看？',
      '仅根据这处划线，说说你的想法。',
      '只看选段，先核对晨光经过哪里，再评价这个写法。',
      '连接出错时怎么处理？',
    ]) {
      await api.discussion.ask(session, q, null, (event) => {
        if (event.type === 'turn') visible.push(event.turn.reply);
      });
    }
    const history = globalThis.document.querySelector('#discussion-history');
    history.value = session;
    history.dispatchEvent(new Event('change'));
    const panel = globalThis.document.querySelector('#discussion-messages');
    const until = Date.now() + 5000;
    while (!panel.textContent.includes('连接出错时怎么处理？') && Date.now() < until)
      await new Promise((r) => setTimeout(r, 30));
    const status = panel.textContent;
    const rows = (await api.discussion.get(session)).turns.slice(-6);
    const wrong = [...panel.querySelectorAll('.discussion-citation')].find(
      (button) => button.textContent === '[99]',
    );
    if (!wrong || wrong.disabled) throw new Error('错误编号未保留');
    const feedback = globalThis.document.querySelector('#discussion-status');
    const before = feedback.textContent;
    const size = globalThis.document.querySelector('#discussion-panel .discussion-size');
    size.click();
    wrong.click();
    while (!feedback.textContent && Date.now() < until) await new Promise((r) => setTimeout(r, 30));
    if (size.getAttribute('aria-expanded') !== 'true') throw Error('失效编号不应改变讨论布局');
    const after = feedback.textContent;
    panel.querySelector('.discussion-citation').click();
    while (size.getAttribute('aria-expanded') === 'true' && Date.now() < until)
      await new Promise((r) => setTimeout(r, 25));
    if (size.getAttribute('aria-expanded') !== 'false' || !panel.getClientRects().length)
      throw Error('打开原文引用应让出正文区域，保留讨论');
    return { visible, rows, status, before, after };
  }, discussion.id);
  const [independent, limited, wrong, opinion, mixed, failed] = delivery.rows;
  for (const turn of delivery.rows.slice(0, 5)) {
    assert.equal(turn.state, 'complete', turn.error);
    assert.equal(turn.speeches[0].state, 'complete');
    assert(delivery.visible.includes(turn.reply));
    assert.doesNotMatch(turn.searchNote || '', /省略|校验|命中/u);
  }
  assert.match(independent.reply, /动静之分.*层次.*颜色变化 \[1\]/su);
  assert.match(limited.reply, /光经过的地方/u);
  assert.equal(wrong.speeches[0].text, '一项杜撰的调查。[99]');
  assert.equal(delivery.before, '');
  assert.equal(delivery.after, '未找到对应的引用来源');
  assert.match(opinion.reply, /叶子的缝隙/u);
  assert.match(mixed.reply, /没有引用的转述.*光有了方向/su);
  assert.match(
    delivery.status,
    /动静之分.*颜色变化.*光经过的地方.*一项杜撰的调查。\[99\].*叶子的缝隙.*没有引用的转述.*光有了方向/su,
  );
  assert.doesNotMatch(delivery.status, /未通过校验|事实核对|当前找到的原文不足|命中 \d+ 条/u);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.speeches[0].state, 'failed');
  assert.equal(failed.speeches[0].text, '');
  assert.match(delivery.status, /连接出错时怎么处理？.*生成失败.*重试/su);
  await invoke(() => {
    const doc = globalThis.document;
    const list = doc.querySelector('#discussion-messages');
    const toggle = doc.querySelector('#discussion-panel .discussion-size');
    const anchor = list.querySelectorAll('.discussion-turn')[2];
    list.scrollTop += anchor.getBoundingClientRect().top - list.getBoundingClientRect().top + 10;
    for (const expanded of [true, false]) {
      toggle.click();
      const y = list.getBoundingClientRect().top;
      const box = anchor.getBoundingClientRect();
      if (toggle.getAttribute('aria-expanded') !== String(expanded) || box.top > y || box.bottom <= y)
        throw Error('切换阅读选区讨论宽度后丢失正在回看的轮次');
    }
  });
  const exchanges = calls.slice(deliveryStart);
  assert.equal(exchanges.length, 6);
  for (const [index, req] of exchanges.entries()) {
    const input = JSON.parse(req.messages.at(-1).content);
    assert.equal(input.question, delivery.rows[index].question);
    if ([1, 3, 4].includes(index)) {
      assert.deepEqual(
        req.tools.map((tool) => tool.function.name),
        ['recall'],
      );
      assert.deepEqual(input.sources, {});
    }
    assert.doesNotMatch(JSON.stringify(req), /不可传给模型的相邻段落/u);
    if (index > 0) assert.match(JSON.stringify(input.history), /动静之分/u);
  }
  assert.match(JSON.stringify(JSON.parse(exchanges[4].messages.at(-1).content).history), /叶子的缝隙/u);
  const failedTarget = failed.id + '/' + failed.speeches[0].id;
  const failureRating = await invoke(
    async (api, { owner, failedTarget }) => {
      const find = (selector) => globalThis.document.querySelector(selector);
      find('#quality-mode').click();
      const deadline = Date.now() + 5000;
      const selector = '[data-target="' + failedTarget + '"]';
      while (!find(selector) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      find(selector).click();
      const excerpt = find('#quality-dialog blockquote').textContent;
      find('.quality-scale button:last-child').click();
      find('.quality-chips button').click();
      find('#quality-save').click();
      while (find('#quality-dialog').open && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 25));
      find('#quality-mode').click();
      const entry = (await api.quality.read(owner)).entries.find((row) => row.target === failedTarget);
      return { excerpt, entry };
    },
    { owner, failedTarget },
  );
  assert.match(failureRating.excerpt, /生成失败/);
  assert.deepEqual(failureRating.entry.reasons, ['生成失败']);
  assert.equal(failureRating.entry.rating, '没帮上');
  assert.equal(calls.length, deliveryStart + exchanges.length);
  console.log('QUALITY_053_OK');
  console.log(
    'DELIVERY_060_OK',
    opinion.state,
    mixed.state,
    'six calls for six questions including one connection failure',
  );
  assert.equal(webQueries.length, beforeEditing[1]);
  await flushMetrics();
  assert.doesNotMatch(
    JSON.stringify(traceBatches),
    /generatedCount|staleCitationCount|missingJudgmentCount|missingVerificationCount|reading\.delivery/u,
  );
  console.log(
    'DELIVERY_050_OK',
    delivery.rows.map((r) => r.state),
    exchanges.length,
  );

  dialog.showOpenDialog = async (_window, options) => {
    assert(options.filters[0].extensions.includes('epub'));
    return { canceled: false, filePaths: [join(root, 'fixture.epub')] };
  };
  const epub = await invoke(async (api) => {
    const find = (selector) => globalThis.document.querySelector(selector);
    async function waitFor(condition) {
      const deadline = Date.now() + 5000;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error('EPUB 界面未就绪 ' + condition);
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
    await waitFor(() => card.querySelector('.book-cover img')?.naturalWidth);
    const cover = card.querySelector('.book-cover img');
    if (card.querySelector('.book-cover svg') || Math.max(cover.naturalWidth, cover.naturalHeight) > 640)
      throw Error('EPUB 封面重复排字或未缩小');
    card.click();
    await waitFor(() => find('.source-epub img')?.complete && !find('#open-discussion').disabled);
    const { body } = await api.library.get(id);
    const code = find('.source-epub pre > code');
    if (!code || !globalThis.getComputedStyle(code).fontFamily.includes('monospace'))
      throw Error('EPUB 代码没有使用等宽字体');
    const walker = globalThis.document.createTreeWalker(code, 4);
    const starts = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.data.trim()) continue;
      const point = globalThis.document.createRange();
      point.setStart(node, 0);
      point.setEnd(node, 1);
      starts.push(point.getBoundingClientRect());
    }
    if (!(
      starts[0].left < starts[1].left &&
      starts[1].left < starts[2].left &&
      starts[0].top < starts[1].top &&
      starts[1].top < starts[2].top
    ))
      throw Error('EPUB 分支缩进或换行丢失');
    if (code.parentNode.getClientRects().length < 2) throw Error('长代码未跨页');
    const range = globalThis.document.createRange();
    range.selectNodeContents(code);
    globalThis.getSelection().removeAllRanges();
    globalThis.getSelection().addRange(range);
    const data = new globalThis.DataTransfer();
    code.dispatchEvent(
      new globalThis.ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }),
    );
    if (!data.getData('text/plain').startsWith('def choose():\n    if ok:\n        return 1\n'))
      throw Error('复制代码没有保留换行或缩进');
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
    const position = () => Number(find('#reading-pane .spread-paper')?.dataset.start);
    const chapterVisible = () => {
      const paper = find('#reading-pane .spread-paper')?.getBoundingClientRect();
      const heading = find('[data-reader-anchor="reading-heading-1"]')?.getBoundingClientRect();
      return (
        paper?.width &&
        heading?.width &&
        heading.left >= paper.left &&
        heading.right <= paper.right &&
        heading.top >= paper.top &&
        heading.bottom <= paper.bottom
      );
    };
    await waitFor(() => position() > 0 && chapterVisible());
    const chapterPage = position();
    find('#back-to-shelf').click();
    await waitFor(() => !find('#shelf-home').hidden);
    if (!((await api.library.list()).locations[id].progress > 0)) throw Error('翻到后续章节没有保存阅读进度');
    find('[data-book="' + id + '"]').click();
    await waitFor(
      () => !find('#reader-view').hidden && !find('#open-discussion').disabled && chapterVisible(),
    );
    if (position() !== chapterPage) throw Error('从书架重开后没有回到原章节');
    return {
      title: find('#document-title').textContent,
      chapters: Array.from(select.options, (option) => option.textContent),
      same: find('.source-epub').textContent === body.text,
      image: find('.source-epub img').naturalWidth,
      anchored: find('[data-reader-anchor="reading-heading-1"]').textContent.trim(),
      navigated: position() > 0 && chapterVisible(),
      marked: anchor.highlighted && body.text.slice(anchor.start, anchor.end),
    };
  });
  if (process.platform === 'darwin') {
    for (const name of ['fixture.txt', 'fixture.epub']) {
      assert.deepEqual(
        readFileSync(join(root, 'desktop', '阅读助理原件', name)),
        readFileSync(join(root, name)),
      );
    }
    console.log('DESKTOP_ORIGINALS_083_OK');
  }
  assert.deepEqual(epub, {
    title: '林间小径',
    chapters: ['目录', '清晨', '黄昏'],
    same: true,
    image: 1,
    anchored: '黄昏',
    navigated: true,
    marked: '一片银杏叶。',
  });
  assert.deepEqual(unexpected, []);
  // 在同一份合成 EPUB 中试读跨段摘录，不发送问题，不新增讨论或永久划线。
  const beforeExcerpt = calls.length;
  await invoke(async (api) => {
    const doc = globalThis.document;
    const find = (selector) => doc.querySelector(selector);
    const frame = () => new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
    const pane = find('#reading-pane');
    const position = () => find('#reading-pane .spread-paper').dataset.start;
    const original = position();
    const panel = find('#discussion-panel');
    const paragraphs = doc.querySelectorAll('.source-epub p');
    const range = doc.createRange();
    range.setStart(paragraphs[1], 0);
    range.setEndAfter(paragraphs[paragraphs.length - 1]);
    const selection = globalThis.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const text = selection.toString().trim();
    await frame();
    await frame();
    if (find('#selection-actions').hidden) throw Error('未能跨段选取原文');
    find('#discuss-selection').click();
    const deadline = Date.now() + 4000;
    while (find('#excerpt-preview').hidden || find('#view-excerpt').textContent !== '查看全部') {
      if (Date.now() > deadline) throw Error('长摘录未就绪');
      await frame();
    }
    const input = find('#discussion-question');
    if (
      doc.activeElement !== input ||
      pane.getBoundingClientRect().right > panel.getBoundingClientRect().left + 1
    )
      throw Error('侧栏遮住正文或未聚焦输入框');
    const partner = find('#companion-switch').textContent;
    const draft = '这段还有哪些细节？';
    input.value = draft;
    const toggle = panel.querySelector('.discussion-size');
    toggle.click();
    find('#view-excerpt').click();
    const sheet = find('#excerpt-sheet');
    if (
      !find('#excerpt-dialog').open ||
      doc.activeElement !== sheet ||
      find('#excerpt-body').textContent !== text
    )
      throw Error('摘录未完整展示或未获得键盘焦点');
    const initial = sheet.scrollHeight;
    sheet.scrollTop = 80;
    find('#excerpt-larger').click();
    if (sheet.scrollHeight <= initial || !sheet.scrollTop) throw Error('长摘录不能滚动或调大字号');
    find('#excerpt-dialog').requestClose();
    await frame();
    if (
      find('#excerpt-dialog').open ||
      doc.activeElement !== find('#view-excerpt') ||
      toggle.getAttribute('aria-expanded') !== 'true'
    )
      throw Error('退出摘录时丢失焦点或展开状态');
    toggle.dispatchEvent(new globalThis.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    if (
      toggle.getAttribute('aria-expanded') !== 'false' ||
      panel.hidden ||
      input.value !== draft ||
      find('#companion-switch').textContent !== partner ||
      find('#discussion-anchor').textContent !== text
    )
      throw Error('折叠后讨论现场不一致');
    find('#close-discussion').click();
    await frame();
    await frame();
    if (position() !== original || globalThis.CSS.highlights.has('reading-preview'))
      throw Error('关闭后未恢复原位置或临时选区未清除');
    const state = await api.library.list();
    if ((await api.discussion.list(state.items.find((item) => item.kind === 'epub').id)).length !== 1)
      throw Error('仅查看摘录不应保存讨论');
  });
  assert.equal(calls.length, beforeExcerpt);
  console.log('DESKTOP_069_OK', images.length + 2, 'local graphics');
  try {
    window.setSize(640, 460);
    if (process.platform === 'darwin') await invoke(checkToolbar, '.reader-toolbar');
    await invoke(async () => {
      const doc = globalThis.document;
      const deadline = Date.now() + 3000;
      while (doc.querySelector('#reading-pane .spread-paper').dataset.columns !== '1') {
        if (Date.now() > deadline) throw Error('窄窗阅读没有自动改为单页');
        await new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
      }
    });
    window.setSize(1440, 960);
    if (process.platform === 'darwin') await invoke(checkToolbar, '.reader-toolbar');
    console.log('BOOK_SPREAD_074_OK', await invoke(checkSpread, 'reader'));
    if (process.env.READING_CHECK_WRITING)
      writeFileSync(join(root, 'book-preview.png'), (await contents.capturePage()).toPNG());
  } finally {
    window.setSize(...size);
  }
  const startWriting = calls.length;
  const writing = await checkWritingWindow(
    invoke,
    async (name) => {
      if (!process.env.READING_CHECK_WRITING) return;
      if (name === 'writing-home') {
        await invoke(() => globalThis.document.querySelector('#start-writing').focus());
        await new Promise((resolve) => setTimeout(resolve, 3900));
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      writeFileSync(join(root, name + '.png'), (await contents.capturePage()).toPNG());
    },
    checkSpread,
  );
  window.setSize(640, 460);
  try {
    if (process.platform === 'darwin') await invoke(checkToolbar, '.writing-toolbar');
    await invoke(() => {
      const find = (selector) => globalThis.document.querySelector(selector);
      find('#writing-discuss').click();
      find('#writing-discuss').click();
      const toggle = find('#writing-chat .discussion-size');
      if (toggle.getAttribute('aria-expanded') !== 'true' || !toggle.getClientRects().length)
        throw Error('窄窗稿件讨论应默认展开且能折叠');
      toggle.click();
      const paper = find('#writing-paper');
      const chat = find('#writing-chat');
      if (
        paper.offsetWidth + chat.offsetWidth !== globalThis.innerWidth ||
        !paper.offsetWidth ||
        chat.scrollWidth > chat.clientWidth ||
        paper.scrollWidth > paper.clientWidth
      )
        throw Error('窄窗折叠后应能同时看到稿件和讨论');
    });
  } finally {
    window.setSize(...size);
  }
  const writingRequests = calls.slice(startWriting).map((r) => JSON.parse(r.messages.at(-1).content));
  assert.equal(writingRequests.length, 3);
  assert.equal(writingRequests[1].history[0].reply, '你在等谁的回信？');
  assert.equal(writingRequests[2].selection, '信箱空着');
  assert(!JSON.stringify(traceBatches).includes('等不到的回信'));
  assert(!JSON.stringify({ calls, webQueries, traceBatches }).includes(writing.marker));
  const finalLog = readFileSync(join(root, 'userData', 'discussion-quality.jsonl'), 'utf8');
  assert.doesNotMatch(finalLog, /等不到的回信|谁的回信|信箱空着|换成一个动作|又开了一遍|修水管/u);
  const rows = parseQualityLog(finalLog);
  const writingRows = rows.filter((row) => row.session === 'writing-' + writing.workId);
  assert.equal(writingRows.length, 2);
  assert(writingRows.every((row) => row.document === 'writing'));
  const writingReply = writingRows.find((row) => row.target !== 'all');
  assert.equal(writingReply.note, writing.marker);
  assert.deepEqual(writingRows.find((row) => row.target === 'all').range, [writingReply.target]);
  assert(rows.some((row) => row.session === owner.session && row.note === marker));
  assert.deepEqual(unexpected, []);
  console.log('QUALITY_067_OK');
  const beforeReading = calls.length;
  await checkReaderSpreads({ root, window, contents, invoke, checkSpread, checkToolbar });
  assert.equal(calls.length, beforeReading);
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
