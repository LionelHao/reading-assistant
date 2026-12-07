const { contextBridge, ipcRenderer, webUtils } = require('electron');

/** 解包来自主进程的书架结果，让页面可用标准异常处理显示反馈。 */
async function libraryCall(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result.error) throw new Error(result.error);
  return result.data;
}

contextBridge.exposeInMainWorld('readingAssistant', {
  library: {
    list: () => libraryCall('library:list'),
    get: id => libraryCall('library:get', id),
    saveLocation: (id, location) => libraryCall('library:save', id, location),
    addWeb: url => ipcRenderer.invoke('library:web', url),
    verifyWeChat: url => ipcRenderer.invoke('library:wechat', url),
    chooseFiles: () => libraryCall('library:choose'),
    addFile: path => ipcRenderer.invoke('library:file', path),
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
