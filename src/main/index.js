import { loadEnvFile } from 'node:process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { app, BrowserWindow, dialog, ipcMain, net, protocol, safeStorage, shell } from 'electron';
import { runReadingRequest } from './reading-request.ts';
import { createLibrary } from './library.js';
import { publicWebUrl } from './web-import.js';
import { importWeChatInWindow } from './wechat-window.js';
import { createDiscussionStore } from './discussion-store.js';
import { createDiscussions } from './discussion.js';
import { createShelfSearch } from './shelf-search.js';
import { createChapterStudy } from './chapter-study.js';
import { createProjectSearch } from './project-search.js';
import { createArchiveSync } from './archive-sync.js';
import { createGitHubPublisher } from './github-publisher.js';
import { suggestArchive } from './archive-agent.js';
import { createModelSettings } from './model-settings.ts';
import { streamModel } from './llm.ts';

const rendererUrl = new URL('reader://app/index.html');
const rendererFolder = new URL('../renderer/', import.meta.url);
const pdfFolder = new URL('../../node_modules/pdfjs-dist/', import.meta.url);
const preloadPath = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const bundledAssets = new Set(['index.html', 'index.js', 'shelf.js', 'pdf-reader.js', 'discussion-panel.js', 'sync-panel.js',
  'settings-panel.js', 'shelf-home.js', 'reading-marks.js', 'chapter-study-panel.js', 'discussion-markdown.js', 'styles.css',
  'assets/reading-hero.jpg', 'assets/reading-covers.jpg']);
protocol.registerSchemesAsPrivileged([
  { scheme: 'reader', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

/** 只向阅读窗口暴露应用界面和 PDF 渲染器需要的静态资源。 */
function registerAssets() {
  protocol.handle('reader', request => {
    const url = new URL(request.url);
    if (url.hostname !== 'app' || request.method !== 'GET') return new Response(null, { status: 404 });
    const path = url.pathname.slice(1);
    const pdf = /^books\/([a-f0-9]{64})\/original\.pdf$/.exec(path);
    if (pdf) {
      const original = join(app.getPath('userData'), 'library', 'documents', pdf[1], 'original');
      return net.fetch(pathToFileURL(original).href).then(response => new Response(response.body, {
        status: response.status, headers: { 'Content-Type': 'application/pdf', 'X-Content-Type-Options': 'nosniff' },
      }));
    }
    if (bundledAssets.has(path)) return net.fetch(new URL(path, rendererFolder).href);
    if (path === 'node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs') {
      return net.fetch(new URL('../../' + path, import.meta.url).href);
    }
    if (path === 'shared/citations.js') return net.fetch(new URL('../shared/citations.js', import.meta.url).href);
    if (/^pdfjs\/pdf(?:\.worker|\.renderer)?\.mjs$/.test(path)) {
      return net.fetch(new URL(`legacy/build/${path.slice(6)}`, pdfFolder).href);
    }
    if (/^pdfjs\/(cmaps|standard_fonts|wasm|iccs)\/[\w.-]+\.[\w]+$/.test(path)) {
      return net.fetch(new URL(path.slice(6), pdfFolder).href);
    }
    return new Response(null, { status: 404 });
  });
}

/** 验证 IPC 请求来自应用主窗口，拒绝其他页面和子框架。 */
function fromReader(event) {
  const frame = event.senderFrame;
  return frame && !frame.parent && frame.url === rendererUrl.href;
}

/** 注册书架读取、导入和阅读位置保存通道。 */
function registerLibrary() {
  const home = app.getPath('userData');
  const modelSettings = createModelSettings(join(home, 'model-settings.enc'), safeStorage);
  const library = createLibrary(join(home, 'library'));
  const shelf = createShelfSearch(join(home, 'indexes', 'shelf.sqlite3'), library);
  const chapterStudy = createChapterStudy(join(home, 'indexes', 'chapter-study.sqlite3'), library, shelf);
  const projects = createProjectSearch(join(home, 'indexes', 'dev-brain.sqlite3'));
  const discussionStore = createDiscussionStore(join(home, 'discussions'));
  app.once('will-quit', projects.close);
  const sync = createArchiveSync({
    database: join(home, 'sync', 'queue.sqlite3'), library, publisher: createGitHubPublisher(), projects, discussionStore,
  });
  const discussions = createDiscussions({
    library, shelf, projects, sync, suggestArchive, chapterStudy, store: discussionStore,
  });
  void shelf.refresh().catch(() => {});
  void projects.refresh();
  void discussionStore.all().then(sessions => Promise.allSettled(sessions
    .filter(session => session.turns.some(turn => turn.state === 'streaming'))
    .map(session => discussions.get(session.id))))
    .then(() => sync.start()).catch(() => {});

  /** 新资料一旦写入书架，就开始更新本机检索索引。 */
  async function indexNew(operation) {
    const result = await operation;
    if (!result.duplicate) void shelf.refresh().catch(() => {});
    sync.enqueueDocument(result.item.id);
    return result;
  }

  async function checkGitHub() {
    try {
      const result = await sync.refreshProjects();
      return { state: 'ready', projects: result.projects.length };
    } catch (error) {
      const state = error.code === 'GH_NOT_INSTALLED' ? 'missing' :
        error.code === 'GH_NOT_AUTHORIZED' ? 'unauthorized' : 'unavailable';
      return { state, message: error.message };
    }
  }

  const actions = {
    'settings:model': () => modelSettings.status(),
    'settings:save-model': (_event, input) => modelSettings.save(input),
    'settings:test-model': async () => {
      const configuration = await modelSettings.status();
      if (!configuration.configured) throw new Error(configuration.error || '请先保存模型配置。');
      const result = await streamModel({
        messages: [{ role: 'user', content: '这是一条模型连接测试，请仅回复 OK。' }],
        tools: [],
        toolChoice: 'none',
        signal: AbortSignal.timeout(15_000),
      }).result();
      if (result.stopReason === 'aborted') throw new Error('模型连接测试超时，请重试。');
      if (result.errorMessage) throw new Error(result.errorMessage);
      if (!result.content.some(part => part.type === 'text' && part.text.trim())) {
        throw new Error('模型没有返回文字，请检查服务地址和模型名称。');
      }
      return { model: configuration.model };
    },
    'settings:dependencies': async () => {
      const [github, ollama, projectIndex] = await Promise.all([checkGitHub(), shelf.checkDependency(), projects.checkDependency()]);
      return { github, ollama, projectIndex };
    },
    'library:list': () => library.list(),
    'library:get': (event, id) => library.get(id, (page, total) => {
      if (!event.sender.isDestroyed()) event.sender.send('library:open-ocr-progress', id, page, total);
    }, { includePdfBytes: false }),
    'library:save': (_event, id, position) => library.saveLocation(id, position),
    'library:star': async (_event, id, starred) => {
      await library.setStarred(id, starred);
      return library.list();
    },
    'library:remove': async (_event, id) => {
      await sync.removeDocument(id, async () => {
        await library.remove(id);
        chapterStudy.remove(id);
        shelf.cancelBook(id);
        void shelf.refresh().catch(() => {});
      });
      return library.list();
    },
    'library:web': (_event, url) => indexNew(library.addWeb(url)),
    'library:wechat': async (event, url) => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      return indexNew(library.addArticle(await importWeChatInWindow(url, parent)));
    },
    'library:choose': async event => {
      const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '阅读资料', extensions: ['txt', 'pdf'] }],
      });
      return result.canceled ? [] : result.filePaths;
    },
    'library:file': (event, path) => indexNew(library.addFile(path, (page, total) => {
      if (!event.sender.isDestroyed()) event.sender.send('library:ocr-progress', page, total);
    })),
    'library:open-link': (_event, value) => {
      publicWebUrl(value);
      return shell.openExternal(new URL(value).href);
    },
    'discussion:create': (_event, id, anchor) => discussions.create(id, anchor),
    'discussion:list': (_event, id) => discussions.list(id),
    'discussion:get': (_event, id) => discussions.get(id),
    'discussion:remove': (_event, id) => discussions.remove(id),
    'discussion:cancel': (_event, id) => discussions.cancel(id),
    'discussion:index-status': () => ({ shelf: shelf.status(), projects: projects.status() }),
    'chapter-study:view': (_event, id) => chapterStudy.view(id),
    'chapter-study:start': (_event, id, chapter) => chapterStudy.start(id, chapter),
    'chapter-study:cancel': (_event, id) => chapterStudy.cancel(id),
    'discussion:propose': (_event, id) => discussions.propose(id),
    'discussion:respond': (_event, id, proposalId, approved) =>
      discussions.respondToProposal(id, proposalId, approved),
    'sync:status': (_event, focus) => sync.status(focus),
    'sync:viewpoints': () => sync.viewpoints(),
    'sync:projects': () => sync.refreshProjects(),
    'sync:configure': (_event, enabled) => sync.configure(enabled),
    'sync:retry': (_event, id) => sync.retry(id),
    'discussion:ask': async (event, requestId, id, prompt, retryOf) => {
      if (typeof requestId !== 'string') throw new Error('无效的讨论请求。');
      const sender = event.sender;
      const controller = new AbortController();
      const abort = () => controller.abort();
      sender.once('destroyed', abort);
      try {
        return await discussions.ask(id, prompt, retryOf, update => {
          if (!sender.isDestroyed()) sender.send('discussion:update', requestId, update);
        }, controller.signal);
      } finally {
        if (!sender.isDestroyed()) sender.removeListener('destroyed', abort);
      }
    },
  };
  for (const [channel, action] of Object.entries(actions)) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!fromReader(event)) return { error: '只能从阅读助理窗口操作书架。' };
      try {
        return { data: await action(event, ...args) };
      } catch (error) {
        return { code: error.code, error: typeof error.code === 'string' && error.code.startsWith('E')
          ? '无法读取或保存资料。请检查文件权限和可用空间。'
          : error.message || '操作失败，请重试。' };
      }
    });
  }
}

/**
 * 创建阅读助理的桌面窗口，设置初始和最小尺寸，再载入本地页面。窗口通过预加载脚本连接主进程，
 * 页面处于隔离环境。函数没有参数，等待它可以等到页面加载结束。加载失败时会记录错误并退出应用。
 * @example await createWindow(); // 在 Electron 准备就绪后打开窗口
 */
async function createWindow() {
  const window = new BrowserWindow({
    width: 1140,
    height: 790,
    minWidth: 640,
    minHeight: 460,
    title: app.name,
    backgroundColor: '#f8f5ee',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());

  try {
    await window.loadURL(rendererUrl.href);
  } catch (error) {
    console.error('无法加载阅读助理窗口。', error);
    app.exit(1);
  }
}

/**
 * Electron 准备就绪后执行应用初始化。先加载项目根目录里的 .env，再注册模型请求和窗口激活的处理函数，
 * 最后创建初始窗口。缺少 .env 时仍进入初始化，其他读取错误会记录并退出。
 * @example 在项目目录运行 npm start，Electron 发出就绪通知后会自动运行此回调。
 */
app.whenReady().then(() => {
  if (!app.isPackaged) {
    try {
      loadEnvFile(new URL('../../.env', import.meta.url));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.error('无法读取项目根目录的 .env。', error.code);
        app.exit(1);
        return;
      }
    }
  }

  registerAssets();
  registerLibrary();

  /**
   * 处理页面发到 model:ask 通道的一次请求。event 提供发送页面的信息，requestId 用于匹配后续进度，
   * prompt 是用户输入的提示词。校验发送方后，把请求交给 runReadingRequest，并将进度发回窗口。
   * 窗口销毁时取消请求。成功时返回完整回复和可用的 token 用量，失败时返回含 error 的对象。
   * @example 页面执行 window.readingAssistant.askModel('你好', console.log)，预加载脚本会触发此处理函数。
   */
  ipcMain.handle('model:ask', async (event, requestId, prompt) => {
    if (!fromReader(event) || typeof requestId !== 'string') {
      return { error: '只能从阅读助理窗口调用模型。' };
    }

    const sender = event.sender;
    const controller = new AbortController();
    /**
     * 当发起请求的页面被销毁时，通知模型请求取消。Electron 会为 destroyed 事件调用它一次。
     * @example 请求生成回复时关闭窗口，abort() 会把 controller.signal 标记为已取消。
     */
    const abort = () => controller.abort();
    sender.once('destroyed', abort);
    let printed = false;
    try {
      return await runReadingRequest(
        prompt,
        /**
         * 接收 runReadingRequest 推来的一条进度 update。页面仍在时，通过 requestId 把进度发回对应请求。
         * 文字片段还会先移除终端控制字符，再写入终端，并记录本次请求已经打印过文字。
         * @example 收到 { type: 'text_delta', delta: '你好' } 时，页面收到这段文字，终端也打印“你好”。
         */
        (update) => {
          if (!sender.isDestroyed()) sender.send('model:update', requestId, update);
          if (update.type === 'text_delta') {
            const text = stripVTControlCharacters(update.delta).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
            process.stdout.write(text);
            printed = true;
          }
        },
        controller.signal,
      );
    } catch (error) {
      return { error: error.message };
    } finally {
      if (!sender.isDestroyed()) sender.removeListener('destroyed', abort);
      if (printed) process.stdout.write('\n');
    }
  });

  /**
   * 应用重新被激活时检查还有没有窗口。窗口数为零时创建窗口，已有窗口时无需创建。
   * @example 在 macOS 关闭最后一个窗口后点击程序坞图标，应用会重新打开一个窗口。
   */
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow();
    }
  });

  void createWindow();
});

/**
 * 最后一个窗口被关闭时按平台处理。macOS 保留应用进程，其他平台调用 app.quit() 退出。
 * @example 在 Windows 关闭唯一的阅读助理窗口会退出应用，在 macOS 可通过程序坞图标重新打开窗口。
 */
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
