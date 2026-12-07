const settings = window.readingAssistant.settings;
const $ = selector => document.querySelector(selector);
const panel = $('#settings-dialog');
const form = $('#settings-model-form');
const baseUrl = $('#settings-base-url');
const model = $('#settings-model-name');
const apiKey = $('#settings-api-key');
const save = $('#settings-save-model');
const test = $('#settings-test-model');
const check = $('#settings-check-dependencies');
const keyStatus = $('#settings-key-status');
const modelStatus = $('#settings-model-status');
const dependencyStatus = $('#settings-dependencies-status');
const results = $('#settings-dependency-results');
let configured = false;

function report(element, message, error = false) {
  element.textContent = message;
  element.classList.toggle('settings-error', error);
}

function modelBusy(busy) {
  baseUrl.disabled = model.disabled = apiKey.disabled = save.disabled = busy;
  test.disabled = busy || !configured;
}

function showModel(state) {
  configured = state.configured;
  baseUrl.value = state.baseUrl;
  model.value = state.model;
  apiKey.value = '';
  keyStatus.textContent = state.source === 'app' ? '密钥已加密保存。同一服务地址留空可沿用。' :
    state.source === 'development' ? '当前使用开发环境的密钥。同一服务地址留空可沿用。' : '输入模型服务提供的密钥。';
  report(modelStatus, state.error || '', Boolean(state.error));
}

async function openSettings() {
  panel.showModal();
  modelBusy(true);
  try {
    showModel(await settings.model());
  } catch (error) {
    report(modelStatus, error.message, true);
  } finally {
    modelBusy(false);
  }
}
for (const button of document.querySelectorAll('[data-open-settings]')) {
  button.addEventListener('click', openSettings);
}
$('#close-settings').addEventListener('click', () => panel.close());
panel.addEventListener('close', () => { apiKey.value = ''; });

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (save.disabled) return;
  modelBusy(true);
  try {
    showModel(await settings.saveModel({ baseUrl: baseUrl.value, model: model.value, apiKey: apiKey.value }));
    report(modelStatus, '模型配置已保存。');
  } catch (error) {
    report(modelStatus, error.message, true);
  } finally {
    modelBusy(false);
  }
});

test.addEventListener('click', async () => {
  modelBusy(true);
  report(modelStatus, '正在测试已保存的连接…');
  try {
    const result = await settings.testModel();
    report(modelStatus, `已收到 ${result.model} 的回复。`);
  } catch (error) {
    report(modelStatus, error.message, true);
  } finally {
    modelBusy(false);
  }
});

function dependencyRow(name, dependency, details) {
  const row = document.createElement('div');
  row.dataset.state = dependency.state;
  const title = document.createElement('dt');
  title.textContent = name;
  const detail = document.createElement('dd');
  detail.textContent = details;
  row.append(title, detail);
  return row;
}

check.addEventListener('click', async () => {
  check.disabled = true;
  report(dependencyStatus, '正在检查连接与本机依赖…');
  try {
    const { github, ollama, projectIndex } = await settings.dependencies();
    const ollamaStatus = {
      ready: `${ollama.model} 已就绪。${ollama.mode === 'hybrid' ? '书架向量检索可用。' : '书架将在后台生成向量。'}`,
      missing: 'Ollama 已运行。请在终端运行 ollama pull bge-m3，安装后重新检查。',
      offline: '未连接本机 Ollama。请启动 Ollama 后重新检查，书架可继续使用关键词检索。',
    };
    const indexStatus = {
      ready: projectIndex.index === 'ready' ? '检索依赖及项目索引已就绪。' : '检索依赖可用，正在检查或刷新项目索引。',
      missing: `未找到项目检索环境。请在 ${projectIndex.path} 安装 dev-brain-rag 和 Python 虚拟环境。`,
      unavailable: `未能启动项目检索。请检查 ${projectIndex.path} 的 Python 环境及依赖。`,
      disabled: '当前环境已关闭项目索引。',
    };
    results.replaceChildren(
      dependencyRow('GitHub 连接', github, github.state === 'ready'
        ? `已连接私有 dev-brain，读取到 ${github.projects} 个项目。` : github.message),
      dependencyRow('书架向量检索', ollama, ollamaStatus[ollama.state]),
      dependencyRow('项目笔记检索', projectIndex, indexStatus[projectIndex.state]),
    );
    report(dependencyStatus, '');
  } catch (error) {
    report(dependencyStatus, error.message, true);
  } finally {
    check.disabled = false;
  }
});
