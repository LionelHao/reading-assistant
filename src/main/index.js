import './ai/observability/bootstrap.ts';
import { loadEnvFile } from 'node:process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, nativeImage, net, protocol, safeStorage } from 'electron';
import { connectWorkspace } from './bootstrap/workspace.js';
import { createServices } from './bootstrap/services.js';
import { flushMetrics } from './ai/observability/metrics.ts';
import { traceStatus } from './ai/observability/transport.ts';
import { registerReaderIpc } from './ipc/reader.js';

const rendererUrl = new URL('reader://app/index.html');
const rendererFolder = new URL('../renderer/', import.meta.url);
const pdfFolder = new URL('../../node_modules/pdfjs-dist/', import.meta.url);
const preloadPath = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const bundledAssets = new Set([
  'index.html',
  'index.js',
  'shelf.js',
  'spread.js',
  'spread-position.js',
  'spread-controls.js',
  'spread-input.js',
  'spread-motion.js',
  'spread.css',
  'vault/workspace.js',
  'vault/workspace.css',
  'vault/ui.js',
  'vault/graph.js',
  'vault/reading.js',
  'vault/editor.js',
  'vault/catalog.js',
  'writing/workspace.js',
  'writing/home.js',
  'writing/conversation.js',
  'writing/editor.js',
  'writing/dialogs.js',
  'writing/markdown.js',
  'writing/workspace.css',
  'assets/book.svg',
  'assets/ink.svg',
  'book-covers.js',
  'assets/covers/covers.json',
  ...Array.from({ length: 36 }, (_, i) => `assets/covers/cover-${String(i + 1).padStart(2, '0')}.svg`),
  'icons.css',
  'shelf-design.css',
  'panels-design.css',
  'discussion-excerpt.js',
  'discussion-excerpt.css',
  'pdf-reader.js',
  'pdf-spread.js',
  'reading-continuation.js',
  'flow-continuation.js',
  'pdf-spread.css',
  'discussion-panel.js',
  'discussion-layout.js',
  'discussion-quality.js',
  'discussion-quality.css',
  'quality-dialog.js',
  'quality-dialog.css',
  'reflection-fields.js',
  'reflection-panel.js',
  'reflection-records.js',
  'reflection-viewpoints.js',
  'research-panel.js',
  'reflection.css',
  'companion-picker.js',
  'companion-editor.js',
  'companion-editor.css',
  'companion-messages.js',
  'lookup-status.js',
  'sync-panel.js',
  'settings-panel.js',
  'shelf-home.js',
  'reading-marks.js',
  'reading-edge.js',
  'highlights/desktop.js',
  'highlights/workspace.js',
  'highlights/elements.js',
  'highlights/model.js',
  'highlights/sources.js',
  'highlights/catalog.js',
  'highlights/management.js',
  'highlights/drafts.js',
  'highlights/messages.js',
  'highlights/workspace.css',
  'chapter-study-panel.js',
  'discussion-markdown.js',
  'styles.css',
  'trace-dashboard.js',
  'trace-dashboard.css',
  'trace-data.js',
  ...[
    'amber-facets',
    'archive',
    'back-to-library',
    'check',
    'chevron-down',
    'close',
    'collapse',
    'contents',
    'delete',
    'discuss-selection',
    'discussion',
    'distant-peaks',
    'expand',
    'highlight',
    'history',
    'import-file',
    'import-web',
    'library-sidebar',
    'next-page',
    'previous-page',
    'quality-tag',
    'retry',
    'return-to-passage',
    'save',
    'search',
    'send',
    'settings',
    'start-writing',
    'stop-generation',
    'thought-review',
    'zoom-in',
    'zoom-out',
    'plus',
    'arrow',
    'pulse',
    'star',
    'more',
    'folder',
    'compass',
    'undo',
    'book',
    'shield',
    'cloud',
  ].map((name) => `assets/icons/${name}.svg`),
]);
protocol.registerSchemesAsPrivileged([
  { scheme: 'reader', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

/** 只向阅读窗口暴露应用界面和 PDF 渲染器需要的静态资源。 */
function registerAssets() {
  protocol.handle('reader', (request) => {
    const url = new URL(request.url);
    if (url.hostname !== 'app' || request.method !== 'GET') return new Response(null, { status: 404 });
    const path = url.pathname.slice(1);
    const pdf = /^books\/([a-f0-9]{64})\/original\.pdf$/.exec(path);
    if (pdf) {
      const original = join(app.getPath('userData'), 'library', 'documents', pdf[1], 'original');
      return net.fetch(pathToFileURL(original).href).then(
        (response) =>
          new Response(response.body, {
            status: response.status,
            headers: { 'Content-Type': 'application/pdf', 'X-Content-Type-Options': 'nosniff' },
          }),
      );
    }
    if (bundledAssets.has(path)) return net.fetch(new URL(path, rendererFolder).href);
    if (path === 'node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs') {
      return net.fetch(new URL('../../' + path, import.meta.url).href);
    }
    if (
      path === 'shared/citations.js' ||
      path === 'shared/pilot-citation.js' ||
      path === 'shared/article-dom.js'
    ) {
      return net.fetch(new URL('../' + path, import.meta.url).href);
    }
    if (/^pdfjs\/pdf(?:\.worker|\.renderer)?\.mjs$/.test(path)) {
      return net.fetch(new URL(`legacy/build/${path.slice(6)}`, pdfFolder).href);
    }
    if (/^pdfjs\/(cmaps|standard_fonts|wasm|iccs)\/[\w.-]+\.[\w]+$/.test(path)) {
      return net.fetch(new URL(path.slice(6), pdfFolder).href);
    }
    return new Response(null, { status: 404 });
  });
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
    // 保留系统窗口按钮。内容区从窗口顶部开始，标题栏可用范围由 Electron 提供给 CSS。
    ...(process.platform === 'darwin' && {
      titleBarStyle: 'hidden',
      titleBarOverlay: true,
      trafficLightPosition: { x: 16, y: 18 },
    }),
    backgroundColor: '#f8f5ee',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());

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
app.whenReady().then(async () => {
  if (process.platform === 'darwin' && app.dock) {
    const icon = nativeImage.createFromPath(fileURLToPath(new URL('./assets/app-icon.png', import.meta.url)));
    if (!icon.isEmpty()) app.dock.setIcon(icon);
  }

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

  console.info(traceStatus());
  registerAssets();
  const services = createServices({
    home: app.getPath('userData'),
    desktop: process.platform === 'darwin' ? app.getPath('desktop') : undefined,
    secureStorage: safeStorage,
    cloudRoot: join(app.getPath('home'), 'Library/Mobile Documents/com~apple~CloudDocs', '阅读助理同步试点'),
    cloudChanged() {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('cloud:changed');
    },
    inboxChanged() {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.webContents.getURL() === rendererUrl.href) window.webContents.send('inbox:changed');
      }
    },
  });
  await services.reflectionReady;
  registerReaderIpc(services, rendererUrl);
  let stopWorkspace;
  if (process.platform === 'darwin') {
    try {
      stopWorkspace = await connectWorkspace(
        join(app.getPath('home'), 'Library/Application Support/ReadingRAG/config.json'),
        app.getPath('userData'), services,
      );
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('个人工作区未接通，请检查检索服务配置。');
    }
  }
  app.once('will-quit', (event) => {
    event.preventDefault();
    stopWorkspace?.();
    services.close();
    // Let Electron finish cancelling this quit event before requesting the final quit.
    void flushMetrics().finally(() => setImmediate(() => app.quit()));
  });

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
