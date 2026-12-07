const sync = window.readingAssistant.sync;
const library = window.readingAssistant.library;
const panel = document.querySelector('#knowledge-sync');
const projects = document.querySelector('#sync-project');
const readProjects = document.querySelector('#sync-projects');
const configure = document.querySelector('#sync-configure');
const retry = document.querySelector('#sync-retry');
const feedback = document.querySelector('#sync-feedback');
const jobs = document.querySelector('#sync-jobs');
const labels = { queued: '待同步', working: '同步中', failed: '待重试', review: '待合入', published: '已同步' };
let latest;
let busy = false;
let focusedArchive;

/** 显示已核对的项目列表和每个同步任务的回读结果。 */
function render(state) {
  const choice = projects.value;
  if (!latest && state.enabled) feedback.textContent = '已连接私有 dev-brain。导入全文会同步到 GitHub。';
  latest = state;
  const options = ['', ...state.projects];
  if (options.join('\n') !== [...projects.options].map(option => option.value).join('\n')) {
    projects.replaceChildren(new Option('Clippings 收件箱', ''), ...state.projects.map(project => new Option(project, project)));
    projects.value = state.projects.includes(choice) ? choice : state.project;
  }
  configure.textContent = state.enabled ? '暂停文本同步' : '启用文本同步';
  retry.hidden = !state.jobs.some(job => ['failed', 'review'].includes(job.status));
  const list = state.jobs.slice(0, 8).map(job => {
    const row = document.createElement('div');
    row.className = 'sync-job';
    const label = `${job.kind === 'archive' ? '讨论' : '资料'} · ${labels[job.status]} · ${job.project || '收件箱'}`;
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
async function run(operation) {
  if (busy) return;
  busy = true;
  readProjects.disabled = configure.disabled = retry.disabled = true;
  try {
    const state = await operation();
    render(state);
    feedback.textContent = state.enabled ? '已连接私有 dev-brain。导入全文会同步到 GitHub。'
      : '启用后，书架已有资料和新导入资料的全文将同步到私有知识库。';
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    busy = false;
    readProjects.disabled = configure.disabled = retry.disabled = false;
  }
}

readProjects.addEventListener('click', () => void run(sync.projects));
configure.addEventListener('click', () => void run(() => sync.configure(!latest?.enabled, projects.value)));
retry.addEventListener('click', () => void run(sync.retry));
projects.addEventListener('change', () => {
  if (latest?.enabled) void run(() => sync.configure(true, projects.value));
});
panel.addEventListener('toggle', () => {
  if (panel.open) void refresh();
});
window.addEventListener('reading-archive-focus', event => {
  focusedArchive = event.detail;
  void refresh();
});

/** 仅轮询本地队列，使展开的对话能显示已同步的 GitHub 链接。 */
async function refresh() {
  if (busy || document.hidden) return;
  try { render(await sync.status(focusedArchive)); }
  catch (error) { if (panel.open) feedback.textContent = error.message; }
}

void refresh();
setInterval(() => {
  if (panel.open || latest?.enabled || focusedArchive) void refresh();
}, 1800);
