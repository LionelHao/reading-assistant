import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { app, BrowserWindow, ipcMain } from 'electron';
import { runReadingRequest } from './reading-request.ts';

const rendererUrl = new URL('../renderer/index.html', import.meta.url);
const preloadPath = fileURLToPath(new URL('./preload.cjs', import.meta.url));

/**
 * 创建阅读助理的桌面窗口，设置初始和最小尺寸，再载入本地页面。窗口通过预加载脚本连接主进程，
 * 页面处于隔离环境。函数没有参数，等待它可以等到页面加载结束。加载失败时会记录错误并退出应用。
 * @example await createWindow(); // 在 Electron 准备就绪后打开窗口
 */
async function createWindow() {
  const window = new BrowserWindow({
    width: 1000,
    height: 680,
    minWidth: 420,
    minHeight: 320,
    title: app.name,
    backgroundColor: '#f8f5ee',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  try {
    await window.loadFile(fileURLToPath(rendererUrl));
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
  try {
    loadEnvFile(new URL('../../.env', import.meta.url));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('无法读取项目根目录的 .env。', error.code);
      app.exit(1);
      return;
    }
  }

  /**
   * 处理页面发到 model:ask 通道的一次请求。event 提供发送页面的信息，requestId 用于匹配后续进度，
   * prompt 是用户输入的提示词。校验发送方后，把请求交给 runReadingRequest，并将进度发回窗口。
   * 窗口销毁时取消请求。成功时返回完整回复和可用的 token 用量，失败时返回含 error 的对象。
   * @example 页面执行 window.readingAssistant.askModel('你好', console.log)，预加载脚本会触发此处理函数。
   */
  ipcMain.handle('model:ask', async (event, requestId, prompt) => {
    const frame = event.senderFrame;
    if (!frame || frame.parent || frame.url !== rendererUrl.href || typeof requestId !== 'string') {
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
