import { createCompanionEditor } from './companion-editor.js';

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
const searchForm = $('#settings-web-search-form');
const searchEnabled = $('#settings-web-search-enabled');
const proxyCompatibility = $('#settings-web-proxy-compatibility');
const searchKey = $('#settings-web-search-key');
const saveSearch = $('#settings-save-web-search');
const searchStatus = $('#settings-web-search-status');
const removeKey = $('#settings-web-remove-key');
const resetSearch = $('#settings-web-reset');
const resetRow = $('#settings-web-reset-row');
const vaultDaily = $('#settings-vault-daily');
const vaultInbox = $('#settings-vault-inbox');
const vaultSave = $('#settings-save-vault');
const vaultStatus = $('#settings-vault-status');
const companionFields = $('#settings-companion-fields');
const defaultCompanion = $('#settings-default-companion');
const companionStatus = $('#settings-companions-status');
const companionSources = [...companionFields.querySelectorAll('input[name]')];
const manageCompanions = $('#settings-manage-companions');
const editor = createCompanionEditor(settings, () => loadCompanions(true));
let companionRevision = 0;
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

function searchBusy(busy) {
  removeKey.disabled = resetSearch.disabled = busy;
  const locked = busy || (!resetRow.hidden && !resetSearch.checked);
  searchEnabled.disabled = proxyCompatibility.disabled = saveSearch.disabled = locked;
  searchKey.disabled = locked || removeKey.checked;
}

function showSearchKeySource(keySource) {
  const status = {
    model: '当前沿用已配置的 DeepSeek 官方模型密钥。',
    dedicated: '已加密保存独立搜索密钥。留空可沿用。',
    development: '当前使用开发环境配置的独立搜索密钥。',
    none: '使用自定义模型服务时，需单独填写 DeepSeek 官方搜索密钥才能查网。',
  };
  $('#settings-web-key-status').textContent = status[keySource];
  $('#settings-web-remove-row').hidden = keySource !== 'dedicated';
}

function showSearch(state) {
  searchEnabled.checked = state.enabled;
  proxyCompatibility.checked = state.proxyCompatibility;
  searchKey.value = '';
  removeKey.checked = resetSearch.checked = false;
  resetRow.hidden = !state.error;
  showSearchKeySource(state.keySource);
  report(searchStatus, state.error || '', Boolean(state.error));
}

removeKey.addEventListener('change', () => searchBusy(false));
resetSearch.addEventListener('change', () => searchBusy(false));

function showVaultStatus(state) {
  const version = sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha) ? sha.slice(0, 8) : '未知';
  const detail = state.error || (state.current ? `已就绪，共 ${state.files} 个文件。` : '正在等待索引更新。');
  report(vaultStatus, `镜像 ${version(state.mirrorSha)} · 索引 ${version(state.indexedSha)}。 ${detail}`, Boolean(state.error));
}

async function loadVault() {
  vaultDaily.disabled = vaultInbox.disabled = vaultSave.disabled = true;
  try {
    const state = await settings.vault();
    vaultDaily.checked = state.preferences.daily;
    vaultInbox.checked = state.preferences.inbox;
    showVaultStatus(state);
    vaultDaily.disabled = vaultInbox.disabled = vaultSave.disabled = false;
  } catch (error) {
    report(vaultStatus, error.message, true);
  }
}

$('#settings-check-vault').addEventListener('click', async () => {
  try {
    showVaultStatus(await settings.vault());
  } catch (error) {
    report(vaultStatus, error.message, true);
  }
});

$('#settings-vault-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (vaultSave.disabled) return;
  vaultDaily.disabled = vaultInbox.disabled = vaultSave.disabled = true;
  try {
    showVaultStatus(await settings.saveVault({ daily: vaultDaily.checked, inbox: vaultInbox.checked }));
  } catch (error) {
    report(vaultStatus, error.message, true);
  } finally {
    vaultDaily.disabled = vaultInbox.disabled = vaultSave.disabled = false;
  }
});

function describeCompanion() {
  $('#settings-companion-description').textContent = defaultCompanion.selectedOptions[0]?.dataset.description || '';
}

function showCompanions({ profiles, preferences, warnings }, preserve = false) {
  const selected = preserve && defaultCompanion.value;
  defaultCompanion.replaceChildren(...profiles.map(profile => {
    const option = new Option(profile.name, profile.id);
    option.dataset.description = profile.description;
    return option;
  }));
  defaultCompanion.value = selected || preferences.defaultId;
  describeCompanion();
  if (!preserve) for (const input of companionSources) input.checked = preferences.sources[input.name] === true;
  editor.update(profiles);
  manageCompanions.disabled = !profiles.length || !settings.getCompanion;
  $('#settings-companion-warnings').textContent = (warnings || []).join(' ');
}

defaultCompanion.addEventListener('change', describeCompanion);
let savingCompanions = false;
async function loadCompanions(preserve = false) {
  if (savingCompanions) return;
  const revision = ++companionRevision;
  if (!preserve) companionFields.disabled = manageCompanions.disabled = true;
  report(companionStatus, '');
  try {
    const state = await settings.companions();
    if (revision !== companionRevision) return;
    showCompanions(state, preserve);
    if (state.error) report(companionStatus, state.error + ' 主动查阅暂时全部关闭。', true);
    companionFields.disabled = false;
  } catch (error) {
    if (revision !== companionRevision) return;
    report(companionStatus, error.message, true);
  }
}

manageCompanions.addEventListener('click', () => editor.open(defaultCompanion.value));
settings.onCompanionsChanged?.(() => {
  if (panel.open) void loadCompanions(!companionFields.disabled);
});

$('#settings-companions-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (companionFields.disabled) return;
  companionRevision++;
  savingCompanions = companionFields.disabled = manageCompanions.disabled = true;
  try {
    const sources = Object.fromEntries(companionSources.map(input => [input.name, input.checked]));
    showCompanions(await settings.saveCompanions({ defaultId: defaultCompanion.value, sources }));
    report(companionStatus, '阅读伙伴设置已保存。');
  } catch (error) {
    report(companionStatus, error.message, true);
  } finally {
    savingCompanions = companionFields.disabled = false;
    manageCompanions.disabled = !settings.getCompanion;
  }
});

// 分类仅滚动到原表单，不卸载控件，也不提交尚未保存的修改。
const sections = [...panel.querySelectorAll('#settings-nav [data-section]')];
for (const button of sections) {
  const section = document.getElementById(button.dataset.section);
  const heading = section.querySelector('h3');
  heading.tabIndex = -1;
  button.addEventListener('click', () => {
    section.scrollIntoView({ block: 'start' });
    heading.focus({ preventScroll: true });
    setCurrent(button);
  });
}

function setCurrent(active) {
  for (const button of sections) {
    if (button === active) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
}

panel.addEventListener('scroll', () => {
  const top = panel.getBoundingClientRect().top + parseFloat(getComputedStyle(panel).scrollPaddingTop) + 5;
  const last = panel.scrollHeight - panel.clientHeight - panel.scrollTop < 2;
  const current = sections.findLast(button => document.getElementById(button.dataset.section).getBoundingClientRect().top <= top);
  const selected = sections.find(button => button.getAttribute('aria-current') === 'true');
  if (last && selected && document.getElementById(selected.dataset.section).getBoundingClientRect().top >= top - 8) return;
  setCurrent(last ? sections.at(-1) : current || sections[0]);
});

async function openSettings() {
  panel.showModal();
  void loadCompanions();
  void loadVault();
  modelBusy(true);
  searchBusy(true);
  try {
    const [modelState, searchState] = await Promise.all([settings.model(), settings.webSearch()]);
    showModel(modelState);
    showSearch(searchState);
  } catch (error) {
    report(modelStatus, error.message, true);
  } finally {
    modelBusy(false);
    searchBusy(false);
  }
}
for (const button of document.querySelectorAll('[data-open-settings]')) {
  button.addEventListener('click', openSettings);
}
$('#close-settings').addEventListener('click', () => panel.close());
panel.addEventListener('close', () => { apiKey.value = ''; searchKey.value = ''; });

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (save.disabled) return;
  modelBusy(true);
  try {
    showModel(await settings.saveModel({ baseUrl: baseUrl.value, model: model.value, apiKey: apiKey.value }));
    showSearchKeySource((await settings.webSearch()).keySource);
    report(modelStatus, '模型配置已保存。');
  } catch (error) {
    report(modelStatus, error.message, true);
  } finally {
    modelBusy(false);
  }
});

searchForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (saveSearch.disabled) return;
  searchBusy(true);
  try {
    const action = resetSearch.checked ? 'reset_unreadable' : removeKey.checked ? 'remove_key' : undefined;
    showSearch(await settings.saveWebSearch({ enabled: searchEnabled.checked, proxyCompatibility: proxyCompatibility.checked,
      apiKey: removeKey.checked ? '' : searchKey.value, ...(action && { action }) }));
    report(searchStatus, '联网设置已保存。');
  } catch (error) {
    report(searchStatus, error.message, true);
  } finally {
    searchBusy(false);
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
      ready: projectIndex.index === 'ready' ? '检索依赖及知识库索引已就绪。' : '检索依赖可用，正在检查或刷新知识库索引。',
      missing: `未找到知识库检索环境。请在 ${projectIndex.path} 安装 dev-brain-rag 和 Python 虚拟环境。`,
      unavailable: `未能启动知识库检索。请检查 ${projectIndex.path} 的 Python 环境及依赖。`,
      disabled: '当前环境已关闭知识库索引。',
    };
    results.replaceChildren(
      dependencyRow('GitHub 连接', github, github.state === 'ready'
        ? `已连接私有 dev-brain，读取到 ${github.projects} 个项目。` : github.message),
      dependencyRow('书架向量检索', ollama, ollamaStatus[ollama.state]),
      dependencyRow('个人知识库检索', projectIndex, indexStatus[projectIndex.state]),
    );
    report(dependencyStatus, '');
  } catch (error) {
    report(dependencyStatus, error.message, true);
  } finally {
    check.disabled = false;
  }
});
