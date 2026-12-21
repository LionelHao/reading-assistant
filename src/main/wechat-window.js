import { BrowserWindow } from 'electron';
import { extractArticleHtml, weChatArticleUrl } from './web-import.js';

const weChatOrigin = 'https://mp.weixin.qq.com';
const verificationOrigins = new Set([weChatOrigin, 'https://t.captcha.qq.com']);
const snapshotScript = `(() => {
  const content = document.querySelector('#js_content');
  if (!content || !content.getClientRects().length || getComputedStyle(content).visibility === 'hidden') return null;
  if (!content.textContent.trim() && !content.querySelector('img[src],img[data-src]')) return null;
  const cover = document.querySelector('meta[property="og:image"],meta[name="twitter:image"]');
  const html = (cover?.outerHTML || '') + content.outerHTML;
  if (html.length > 8000000) return { oversized: true };
  return {
    url: location.href,
    html,
    title: document.querySelector('#activity-name')?.textContent?.trim() ||
      document.querySelector('meta[property="og:title"]')?.content,
    byline: document.querySelector('#js_name')?.textContent?.trim(),
  };
})()`;

/** 确认所显示的页面仍是用户选择的微信文章，忽略验证补充的查询参数。 */
function sameArticle(value, requested) {
  const url = URL.parse(value);
  const articleParameters = ['__biz', 'mid', 'idx', 'sn'];
  return url?.origin === weChatOrigin && url.pathname.replace(/\/$/, '') === requested.pathname.replace(/\/$/, '') &&
    articleParameters.every(key => !requested.searchParams.has(key) ||
      url.searchParams.get(key) === requested.searchParams.get(key));
}

/** 在独立的可见微信窗口等待官方原页。只读取文章正文，不读取验证页面或会话凭据。 */
async function openArticleInWindow(source, parent) {
  const window = new BrowserWindow({
    parent,
    width: 880,
    height: 740,
    title: '微信文章访问验证',
    webPreferences: {
      partition: 'reader-wechat-verification',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      safeDialogs: true,
    },
  });
  const contents = window.webContents;
  const session = contents.session;
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  /** 此窗口只用于阅读文章和完成页面验证。 */
  const preventDownload = event => event.preventDefault();
  session.on('will-download', preventDownload);
  window.on('page-title-updated', event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  /** 允许微信官方页面完成正常的验证导航，保留跨域的主窗口隔离。 */
  function keepNavigationInWeChat(event) {
    if (event.isMainFrame !== false && !verificationOrigins.has(URL.parse(event.url)?.origin)) {
      event.preventDefault();
    }
  }
  contents.on('will-navigate', keepNavigationInWeChat);
  contents.on('will-redirect', keepNavigationInWeChat);

  return new Promise((resolve, reject) => {
    let timer;
    let finished = false;
    /** 无论打开失败、用户关闭还是取到文章，都撤销轮询和会话监听。 */
    function finish(error, snapshot) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      session.removeListener('will-download', preventDownload);
      if (!window.isDestroyed()) window.destroy();
      if (error) reject(error);
      else resolve(snapshot);
    }

    /** 每次只检查一个已经加载的页面，避免跳转期间读取旧文档。 */
    async function readWhenAvailable() {
      if (finished) return;
      if (sameArticle(contents.getURL(), source)) {
        try {
          const data = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: snapshotScript }]);
          if (finished) return;
          if (data?.oversized) {
            finish(new Error('微信文章正文太大，无法导入。'));
            return;
          }
          if (data && sameArticle(data.url, source)) {
            finish(null, data);
            return;
          }
        } catch {
          // 验证提交或跳转中的页面会销毁执行环境，等下一次再读取。
        }
      }
      if (!finished) timer = setTimeout(readWhenAvailable, 600);
    }

    window.once('closed', () => finish(Object.assign(
      new Error('微信窗口已关闭。可重新打开验证后导入。'), { code: 'WECHAT_VERIFICATION_REQUIRED' },
    )));
    contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) finish(new Error('微信页面无法打开，请检查网络后重试。'));
    });
    void window.loadURL(source.href).catch(error => {
      if (error.code !== 'ERR_ABORTED') finish(new Error('微信页面无法打开，请检查网络后重试。'));
    });
    timer = setTimeout(readWhenAvailable, 600);
  });
}

/** 验证通过后使用与公开网页一致的清理与保存格式。 */
export async function importWeChatInWindow(value, parent) {
  const source = weChatArticleUrl(value);
  const { html, title, byline } = await openArticleInWindow(source, parent);
  const article = await extractArticleHtml(source, source, html, { metadata: { title, byline } });
  return { ...article, importMethod: 'wechat-browser' };
}
