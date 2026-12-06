import { fileURLToPath } from 'node:url';
import { app, BrowserWindow } from 'electron';

const rendererPath = fileURLToPath(new URL('../renderer/index.html', import.meta.url));

async function createWindow() {
  const window = new BrowserWindow({
    width: 1000,
    height: 680,
    minWidth: 420,
    minHeight: 320,
    title: app.name,
    backgroundColor: '#f8f5ee',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  try {
    await window.loadFile(rendererPath);
  } catch (error) {
    console.error('无法加载阅读助理窗口。', error);
    app.exit(1);
  }
}

app.whenReady().then(() => {
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow();
    }
  });

  void createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
