import { workspaceAPI } from './api.js';
import { openWriting } from './writing.js';
import { openVault } from './vault.js';

const send = (method, args) => window.webkit.messageHandlers.workspace.postMessage({ method, args });
const api = workspaceAPI(async (method, ...args) => {
  // Remove omitted optional properties before passing JS values to WebKit.
  const result = await send(method, JSON.parse(JSON.stringify(args)));
  return JSON.parse(result);
});
const exit = () => send('close', []);
const status = document.getElementById('notice');
let timer;
function feedback(text) {
  status.textContent = text;
  status.hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => {
    status.hidden = true;
  }, 5200);
}

async function start() {
  const screen = await send('screen', []);
  if (screen === 'vault') return openVault(api, exit, feedback);
  return openWriting(api, exit, feedback, screen === 'start');
}
start().catch(() => {
  const back = document.createElement('button');
  back.textContent = '返回书架';
  back.onclick = exit;
  document.getElementById('mobile-root').replaceChildren(back);
  feedback('无法打开个人工作区，请检查 Mac 和私网连接。');
});
