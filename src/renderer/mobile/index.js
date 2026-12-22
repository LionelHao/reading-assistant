import { installHighlights } from '../highlights/workspace.js';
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
  const options = await send('highlights', []);
  const standalone = screen === 'highlights';
  const ui = installHighlights(api, {
    ...options,
    standalone,
    exit: (args) => send('close', args),
    bridge: (method, args) => send(method, JSON.parse(JSON.stringify(args))),
  });
  if (standalone) {
    await ui.ready;
    const { mode, id, markIds } = options;
    const resumed = ui.chat.restoreReader(options);
    if (mode === 'resume') return resumed ? ui.chat.render() : ui.chat.history();
    if (mode === 'drafts') return ui.chat.history();
    if (mode === 'search') return ui.list();
    if (markIds?.length && mode === 'tools') return ui.show(markIds);
    if (markIds?.length && mode === 'discuss') return ui.chat.use(markIds);
    return ui.list('book', id);
  }
  if (screen === 'vault') await openVault(api, exit, feedback);
  else await openWriting(api, exit, feedback, screen === 'start');
  if (options?.reveal) {
    await ui.ready;
    const mark = ui.mark(options.reveal.id);
    if (mark && !mark.unavailable) await ui.locate(mark, () => ui.list(mark.kind, mark.sourceId));
  }
}
start().catch(() => {
  const panel = document.createElement('section');
  panel.className = 'workspace-unavailable';
  const message = document.createElement('p');
  message.setAttribute('role', 'alert');
  message.textContent = '暂时无法打开工作区，请检查 Mac 和私网连接。';
  const back = document.createElement('button');
  back.className = 'primary';
  back.textContent = '返回书架';
  back.onclick = exit;
  panel.append(message, back);
  document.getElementById('mobile-root').replaceChildren(panel);
});
