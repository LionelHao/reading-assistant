import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, session } from 'electron';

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
globalThis.fetch = async (input, options) => {
  const url = String(input);
  if (url === 'https://api.smith.langchain.com/runs/batch' && process.env.READING_CHECK_TRACE === 'full') {
    traceBatches.push(JSON.parse(Buffer.from(options.body).toString('utf8')).post);
    return new Response('{}', { status: 200 });
  }
  if (url.startsWith('http://127.0.0.1:11434/api/')) return new Response(null, { status: 503 });
  if (url !== 'https://model.invalid/v1/chat/completions') {
    unexpected.push('model network');
    throw new Error('Unexpected network request');
  }
  const request = JSON.parse(options.body);
  calls.push(request);
  const trial = request.tools?.some((tool) => tool.function.name === 'count_text');
  const count = trial && request.tool_choice === 'auto';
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
    : { content: request.messages.at(-1).role === 'tool' ? '9 个字符。' : '晨光透过树叶。[1]' };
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
  const imported = await invoke((api, file) => api.library.addFile(file), join(root, 'fixture.txt'));
  assert(!imported.error, imported.error);
  const id = imported.data.item.id;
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
  assert.equal(saved.turns[0].reply, '晨光透过树叶。[1]');
  assert(updates.some((event) => event.type === 'turn' && event.turn.state === 'streaming'));
  assert(updates.some((event) => event.type === 'turn' && event.turn.state === 'complete'));
  assert.equal(calls.length, 5);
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
  assert.deepEqual(unexpected, []);
  // The normal will-quit hook must drain metrics and terminate the app unaided.
  app.once('quit', () =>
    console.log('ELECTRON_SMOKE_OK', {
      calls: calls.length,
      updates: updates.length,
      traces: traceBatches.length,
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
