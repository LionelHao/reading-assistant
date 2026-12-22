const { contextBridge, ipcRenderer, webUtils } = require('electron');

if (process.platform === 'darwin') {
  window.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('mac-titlebar'), { once: true });
}

/** 解包来自主进程的书架结果，让页面可用标准异常处理显示反馈。 */
async function libraryCall(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result.error) throw new Error(result.error);
  return result.data;
}

contextBridge.exposeInMainWorld('readingAssistant', {
  highlights: {
    read: () => libraryCall('highlights:read'),
    change: command => libraryCall('highlights:change',command),
    ask: draft => libraryCall('highlights:ask',draft),
  },
  vaultOpen: () => libraryCall('vault:open'),
  vaultDraft: draft => libraryCall('vault:draft', draft),
  vaultPreview: draft => libraryCall('vault:preview', draft),
  vaultPublish: token => libraryCall('vault:publish', token),
  writing: {
    list: () => libraryCall('writing:list'),
    get: id => libraryCall('writing:get', id),
    create: input => libraryCall('writing:create', input),
    project: name => libraryCall('writing:project', name),
    idea: text => libraryCall('writing:idea', text),
    sources: choices => libraryCall('writing:sources', choices),
    startFromViewpoint: id => libraryCall('writing:start-from-viewpoint', id),
    edit: input => libraryCall('writing:edit', input),
    change: input => libraryCall('writing:change', input),
    cancel: id => libraryCall('writing:cancel', id),
    preview: (id, version) => libraryCall('writing:preview', id, version),
    publish: token => libraryCall('writing:publish', token),
    cancelPreview: token => libraryCall('writing:cancel-preview', token),
    ask: async (input, onUpdate) => {
      const requestId = globalThis.crypto.randomUUID();
      const listener = (_event, id, update) => {
        if (id === requestId) onUpdate(update);
      };
      ipcRenderer.on('writing:update', listener);
      try {
        return await libraryCall('writing:ask', requestId, input);
      } finally {
        ipcRenderer.removeListener('writing:update', listener);
      }
    },
  },
  modelExample: () => libraryCall('model:example'),
  refreshCloud: () => libraryCall('cloud:refresh'),
  onCloudChange: fn => ipcRenderer.on('cloud:changed', () => fn()),
  inbox: {
    list: () => libraryCall('inbox:list'),
    resume: (mid, position) => libraryCall('inbox:resume', mid, position),
    onChange: fn => {
      ipcRenderer.on('inbox:changed', () => fn());
    },
  },
  readDiscussionTraces: () => libraryCall('telemetry:read'),
  discussionContentStatus: () => libraryCall('telemetry:content-status'),
  setDiscussionContentEnabled: enabled => libraryCall('telemetry:set-content', enabled),
  readDiscussionModelContent: (traceId, spanId) => libraryCall('telemetry:read-model-content', traceId, spanId),
  settings: {
    companions: () => libraryCall('settings:companions'),
    saveCompanions: input => libraryCall('settings:save-companions', input),
    getCompanion: id => libraryCall('settings:get-companion', id),
    createCompanion: input => libraryCall('settings:create-companion', input),
    updateCompanion: input => libraryCall('settings:update-companion', input),
    restoreCompanion: input => libraryCall('settings:restore-companion', input),
    onCompanionsChanged: fn => {
      const refresh = () => fn();
      ipcRenderer.on('companions:changed', refresh);
      return () => ipcRenderer.removeListener('companions:changed', refresh);
    },
    vault: () => libraryCall('settings:vault'),
    model: () => libraryCall('settings:model'),
    saveModel: input => libraryCall('settings:save-model', input),
    webSearch: () => libraryCall('settings:web-search'),
    saveWebSearch: input => libraryCall('settings:save-web-search', input),
    testModel: () => libraryCall('settings:test-model'),
    dependencies: () => libraryCall('settings:dependencies'),
  },
  reflection: {
    snapshot: () => libraryCall('reflection:snapshot'),
    dashboard: () => libraryCall('reflection:dashboard'),
    research: command => libraryCall('reflection:research', command),
    source: (review, number) => libraryCall('reflection:source', review, number),
    change: command => libraryCall('reflection:change', command),
    impact: session => libraryCall('reflection:impact', session),
    start: input => libraryCall('reflection:start', input),
    cancel: () => libraryCall('reflection:cancel'),
    preview: () => libraryCall('reflection:preview'),
    publish: token => libraryCall('reflection:publish', token),
  },
  quality: {
    read: owner => libraryCall('quality:read', owner),
    change: (owner, command) => libraryCall('quality:change', owner, command),
  },
  discussion: {
    create: (id, anchor) => libraryCall('discussion:create', id, anchor),
    list: id => libraryCall('discussion:list', id),
    get: id => libraryCall('discussion:get', id),
    remove: (id, choice) => libraryCall('discussion:remove', id, choice),
    cancel: id => libraryCall('discussion:cancel', id),
    resolveCitation: (id, turnId, speechId, number) =>
      libraryCall('discussion:resolve-citation', id, turnId, speechId, number),
    indexStatus: () => libraryCall('discussion:index-status'),
    retryIndex: (...args) => args.length
      ? Promise.reject(new Error('只能重试当前书架的索引。'))
      : libraryCall('discussion:retry-index'),
    propose: id => libraryCall('discussion:propose', id),
    respond: (id, proposalId, approved) =>
      libraryCall('discussion:respond', id, proposalId, approved),
    dismiss: (id, turnId) => libraryCall('discussion:dismiss', id, turnId),
    ask: async (id, prompt, retryOf, onUpdate, options) => {
      const requestId = globalThis.crypto.randomUUID();
      /** 将属于本次请求的对话进度交给页面。 */
      const listener = (_event, updateId, data) => {
        if (updateId === requestId) onUpdate(data);
      };
      ipcRenderer.on('discussion:update', listener);
      try {
        return await libraryCall('discussion:ask', requestId, id, prompt, retryOf, options);
      } finally {
        ipcRenderer.removeListener('discussion:update', listener);
      }
    },
  },
  chapterStudy: {
    view: id => libraryCall('chapter-study:view', id),
    start: (id, chapter) => libraryCall('chapter-study:start', id, chapter),
    cancel: id => libraryCall('chapter-study:cancel', id),
  },
  sync: {
    status: focus => libraryCall('sync:status', focus),
    viewpoints: () => libraryCall('sync:viewpoints'),
    projects: () => libraryCall('sync:projects'),
    configure: enabled => libraryCall('sync:configure', enabled),
    retry: id => libraryCall('sync:retry', id),
  },
  library: {
    list: () => libraryCall('library:list'),
    cover: id => libraryCall('library:cover', id),
    get: async (id, onProgress) => {
      if (!onProgress) return libraryCall('library:get', id);
      const listener = (_event, documentId, page, total) => {
        if (documentId === id) onProgress(page, total);
      };
      ipcRenderer.on('library:open-ocr-progress', listener);
      try {
        return await libraryCall('library:get', id);
      } finally {
        ipcRenderer.removeListener('library:open-ocr-progress', listener);
      }
    },
    saveLocation: (id, location) => libraryCall('library:save', id, location),
    setStarred: (id, starred) => libraryCall('library:star', id, starred),
    remove: (id, options) => libraryCall('library:remove', id, options),
    addWeb: url => ipcRenderer.invoke('library:web', url),
    verifyWeChat: url => ipcRenderer.invoke('library:wechat', url),
    chooseFiles: () => libraryCall('library:choose'),
    addFile: async (path, onProgress) => {
      const listener = (_event, page, total) => onProgress?.(page, total);
      ipcRenderer.on('library:ocr-progress', listener);
      try {
        return await ipcRenderer.invoke('library:file', path);
      } finally {
        ipcRenderer.removeListener('library:ocr-progress', listener);
      }
    },
    filePath: file => webUtils.getPathForFile(file),
    openLink: url => libraryCall('library:open-link', url),
  },
  /**
   * 让页面通过 Electron 的进程间通信向主进程提交提示词。prompt 是提示词，onUpdate 是页面提供的进度处理函数。
   * 每次调用生成独立的请求编号，用它接收对应的文字片段和工具进度。无论请求成功还是失败，都移除本次监听器。
   * 等待返回值可得到主进程返回的回复对象，其中成功时有 text，主进程报告错误时有 error。
   * @example
   * const reply = await window.readingAssistant.askModel('什么是主题阅读？', console.log);
   * console.log(reply.error ?? reply.text);
   */
  askModel: async (prompt, onUpdate) => {
    const requestId = globalThis.crypto.randomUUID();
    /**
     * Electron 每发来一条 model:update 消息就运行此函数。第一个参数 _event 是 Electron 的事件对象。
     * id 匹配当前请求编号时，才把 update 交给该次调用传入的 onUpdate。
     * @example
     * listener(null, requestId, { type: 'text_delta', delta: '你好' }); // 把这段文字交给当前页面回调
     */
    const listener = (_event, id, update) => {
      if (id === requestId) onUpdate(update);
    };
    ipcRenderer.on('model:update', listener);
    try {
      return await ipcRenderer.invoke('model:ask', requestId, prompt);
    } finally {
      ipcRenderer.removeListener('model:update', listener);
    }
  },
});
