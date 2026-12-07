const sync = window.readingAssistant.sync;
const library = window.readingAssistant.library;
const panel = document.querySelector('#knowledge-sync');
const destination = document.querySelector('#sync-destination');
const repository = document.querySelector('#sync-repository');
const books = document.querySelector('#sync-books');
const viewpoints = document.querySelector('#sync-viewpoints');
const checkConnection = document.querySelector('#sync-projects');
const configure = document.querySelector('#sync-configure');
const retry = document.querySelector('#sync-retry');
const feedback = document.querySelector('#sync-feedback');
const jobs = document.querySelector('#sync-jobs');
const labels = { queued: '待同步', working: '同步中', failed: '待重试', review: '待合入', published: '已同步' };
let latest;
let busy = false;
let focusedArchive;

function syncMessage(state) {
  const prefix = state.enabled ? '已启用。' : '启用后，';
  return `${prefix}资料全文和逐轮讨论都会写入各自的书籍目录。`;
}

/** 显示固定的资料写入位置和每个同步任务的回读结果。 */
function render(state) {
  if (!latest) {
    repository.textContent = state.repository;
    books.textContent = state.booksFolder + '/';
    viewpoints.textContent = state.viewpointsFolder + '/';
    destination.hidden = false;
    feedback.textContent = syncMessage(state);
  }
  latest = state;
  configure.textContent = state.enabled ? '暂停资料与讨论同步' : '启用资料与讨论同步';
  retry.hidden = !state.jobs.some(job => ['failed', 'review'].includes(job.status));
  const list = state.jobs.slice(0, 8).map(job => {
    const row = document.createElement('div');
    row.className = 'sync-job';
    const archive = job.kind === 'archive';
    const deletion = job.kind === 'discussion-delete';
    const folder = job.layout === 'areas' ? (archive ? '观点' : '书籍') : (job.project || '原收件箱');
    const label = deletion ? `删除讨论 · ${job.status === 'published' ? (job.remote ? '知识库已删除' : '仅本机已删除') : labels[job.status]}` :
      `${archive ? '观点归档' : job.kind === 'discussion' ? '讨论记录' : '资料'} · ${labels[job.status]} · ${folder}`;
    row.append(document.createTextNode(label));
    if (job.error) {
      const error = document.createElement('small');
      error.textContent = job.error;
      row.append(error);
    }
    if (job.receipt?.url) {
      const link = document.createElement('button');
      link.type = 'button';
      link.textContent = 'GitHub';
      link.addEventListener('click', () => {
        void library.openLink(job.receipt.url).catch(error => { feedback.textContent = error.message; });
      });
      row.append(link);
    }
    return row;
  });
  jobs.replaceChildren(...list);
  window.dispatchEvent(new CustomEvent('reading-sync-status', { detail: state }));
}

/** 处理在平台设置中明确触发的同步操作。 */
async function run(operation, message = syncMessage) {
  if (busy) return;
  busy = true;
  checkConnection.disabled = configure.disabled = retry.disabled = true;
  try {
    const state = await operation();
    render(state);
    feedback.textContent = message(state);
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    busy = false;
    checkConnection.disabled = configure.disabled = retry.disabled = false;
  }
}

checkConnection.addEventListener('click', () => void run(sync.projects,
  state => `已连接 ${state.repository}。`));
configure.addEventListener('click', () => void run(() => sync.configure(!latest?.enabled)));
retry.addEventListener('click', () => void run(sync.retry));
panel.addEventListener('toggle', () => {
  if (panel.open) void refresh();
});
window.addEventListener('reading-archive-focus', event => {
  focusedArchive = event.detail;
  void refresh();
});
window.addEventListener('reading-sync-refresh', () => void refresh());

/** 仅轮询本地队列，使展开的对话能显示已同步的 GitHub 链接。 */
async function refresh() {
  if (busy || document.hidden) return;
  try { render(await sync.status(focusedArchive)); }
  catch (error) { if (panel.open) feedback.textContent = error.message; }
}

void refresh();
setInterval(() => {
  if (panel.open || latest?.enabled || focusedArchive || latest?.jobs.some(job =>
    job.kind === 'discussion-delete' && ['queued', 'working'].includes(job.status))) void refresh();
}, 1800);
