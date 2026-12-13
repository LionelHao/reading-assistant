import { BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { importWeChatInWindow } from '../wechat-window.js';
import { publicWebUrl } from '../web-import.js';
import { runReadingRequest } from '../reading-request.ts';
import { testConnection } from '../application/model-test.ts';
import { prompt } from '../ai/prompts/index.ts';

/** Limit every operation to the main frame of the app's own reader. */
export function registerReaderIpc(services, rendererUrl) {
  const {
    library,
    modelSettings,
    companionSettings,
    telemetry,
    chapterStudy,
    shelf,
    projects,
    cloudShelf,
    discussions,
    sync,
    checkGitHub,
    indexNew,
    refreshShelf,
    shelfStatus,
    retryShelf,
  } = services;
  function fromReader(event) {
    const frame = event.senderFrame;
    return frame && !frame.parent && frame.url === rendererUrl.href;
  }
  const actions = {
    'settings:companions': () => companionSettings.status(),
    'settings:save-companions': (_event, input) => companionSettings.save(input),
    'discussion:dismiss': (_event, id, turnId) => discussions.dismiss(id, turnId),
    'settings:vault': () => projects.vaultStatus(),
    'settings:save-vault': (_event, input) => projects.savePreferences(input),
    'settings:model': () => modelSettings.status(),
    'settings:save-model': (_event, input) => modelSettings.save(input),
    'settings:web-search': () => modelSettings.webSearchStatus(),
    'settings:save-web-search': (_event, input) => modelSettings.saveWebSearch(input),
    'settings:test-model': async () => testConnection(await modelSettings.status()),
    'model:example': () => prompt('model.demo', { text: '读书让人保持好奇。' }),
    'settings:dependencies': async () => {
      const [github, ollama, projectIndex] = await Promise.all([
        checkGitHub(),
        shelf.checkDependency(),
        projects.checkDependency(),
      ]);
      return { github, ollama, projectIndex };
    },
    'cloud:refresh': () => cloudShelf.refresh(),
    'inbox:list': () => services.inbox.list(),
    'inbox:resume': async (event, mid, position) => {
      if (
        typeof mid !== 'string' ||
        !/^om_[a-zA-Z0-9_-]{1,128}$/.test(mid) ||
        !Number.isSafeInteger(position) ||
        position < 0
      )
        throw new Error('无效的飞书导入任务。');
      const parent = BrowserWindow.fromWebContents(event.sender);
      await services.inbox.resume(mid, position, (url) => importWeChatInWindow(url, parent));
    },
    'library:list': async () => {
      const result = await library.list();
      const { documents } = shelfStatus();
      if (
        result.items.length !== Object.keys(documents).length ||
        result.items.some((item) => !Object.hasOwn(documents, item.id))
      )
        void refreshShelf();
      return result;
    },
    'library:get': (event, id) =>
      library.get(
        id,
        (page, total) => {
          if (!event.sender.isDestroyed()) event.sender.send('library:open-ocr-progress', id, page, total);
        },
        { includePdfBytes: false },
      ),
    'library:save': (_event, id, position) => library.saveLocation(id, position),
    'library:star': async (_event, id, starred) => {
      await library.setStarred(id, starred);
      return library.list();
    },
    'library:remove': async (_event, id) => {
      await sync.removeDocument(id, async () => {
        await library.remove(id);
        chapterStudy.remove(id);
        shelf.cancelBook(id);
        void refreshShelf();
      });
      return library.list();
    },
    'library:web': (_event, url) => indexNew(library.addWeb(url)),
    'library:wechat': async (event, url) => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      return indexNew(library.addArticle(await importWeChatInWindow(url, parent)));
    },
    'library:choose': async (event) => {
      const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '阅读资料', extensions: ['txt', 'pdf', 'epub'] }],
      });
      return result.canceled ? [] : result.filePaths;
    },
    'library:file': (event, path) =>
      indexNew(
        library.addFile(path, (page, total) => {
          if (!event.sender.isDestroyed()) event.sender.send('library:ocr-progress', page, total);
        }),
      ),
    'library:open-link': (_event, value) => {
      publicWebUrl(value);
      return shell.openExternal(new URL(value).href);
    },
    'discussion:create': (_event, id, anchor) => discussions.create(id, anchor),
    'discussion:list': (_event, id) => discussions.list(id),
    'discussion:get': (_event, id) => discussions.get(id),
    'discussion:remove': (_event, id, choice) => discussions.remove(id, choice),
    'reflection:snapshot': () => discussions.reflection.snapshot(),
    'reflection:dashboard': () => discussions.reflection.dashboard(),
    'reflection:research': (_event, command) => discussions.reflection.research(command),
    'reflection:source': (_event, review, number) => discussions.reflection.source(review, number),
    'reflection:change': (_event, command) => discussions.reflection.change(command),
    'reflection:impact': (_event, session) => discussions.reflection.impact(session),
    'reflection:preview': () => discussions.reflection.preview(),
    'reflection:publish': (_event, token) => discussions.reflection.publish(token),
    'reflection:cancel': () => discussions.reflection.cancel(),
    'reflection:start': async (event, input) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      const sender = event.sender;
      sender.once('destroyed', abort);
      try {
        return await discussions.reflection.start(input, controller.signal);
      } finally {
        if (!sender.isDestroyed()) sender.removeListener('destroyed', abort);
      }
    },
    'discussion:cancel': (_event, id) => discussions.cancel(id),
    'discussion:index-status': () => ({ shelf: shelfStatus(), projects: projects.status() }),
    'discussion:retry-index': (_event, ...args) => {
      if (args.length) throw new Error('只能重试当前书架的索引。');
      return retryShelf();
    },
    'telemetry:read': () => telemetry.read(),
    'telemetry:content-status': () => telemetry.isContentEnabled(),
    'telemetry:set-content': (_event, enabled) => telemetry.setContentEnabled(enabled),
    'telemetry:read-model-content': (_event, traceId, spanId) => telemetry.readModelContent(traceId, spanId),
    'chapter-study:view': (_event, id) => chapterStudy.view(id),
    'chapter-study:start': (_event, id, chapter) => chapterStudy.start(id, chapter),
    'chapter-study:cancel': (_event, id) => chapterStudy.cancel(id),
    'discussion:propose': (_event, id) => discussions.propose(id),
    'discussion:respond': (_event, id, proposalId, approved) =>
      discussions.respondToProposal(id, proposalId, approved),
    'sync:status': (_event, focus) => sync.status(focus),
    'sync:viewpoints': () => sync.viewpoints(),
    'sync:projects': () => sync.refreshProjects(),
    'sync:configure': (_event, enabled) => sync.configure(enabled),
    'sync:retry': (_event, id) => sync.retry(id),
    'discussion:ask': async (event, requestId, id, prompt, retryOf, options) => {
      if (typeof requestId !== 'string') throw new Error('无效的讨论请求。');
      const sender = event.sender;
      const controller = new AbortController();
      const abort = () => controller.abort();
      sender.once('destroyed', abort);
      try {
        return await discussions.ask(
          id,
          prompt,
          retryOf,
          (update) => {
            if (!sender.isDestroyed()) sender.send('discussion:update', requestId, update);
          },
          controller.signal,
          options,
        );
      } finally {
        if (!sender.isDestroyed()) sender.removeListener('destroyed', abort);
      }
    },
  };
  for (const [channel, action] of Object.entries(actions)) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!fromReader(event)) return { error: '只能从阅读助理窗口操作书架。' };
      try {
        return { data: await action(event, ...args) };
      } catch (error) {
        return {
          code: error.code,
          error:
            typeof error.code === 'string' && error.code.startsWith('E')
              ? '无法读取或保存资料。请检查文件权限和可用空间。'
              : error.message || '操作失败，请重试。',
        };
      }
    });
  }

  ipcMain.handle('model:ask', async (event, requestId, text) => {
    if (!fromReader(event) || typeof requestId !== 'string') return { error: '无效的模型请求。' };
    const sender = event.sender;
    const controller = new AbortController();
    const abort = () => controller.abort();
    sender.once('destroyed', abort);
    try {
      return await runReadingRequest(
        text,
        (update) => {
          if (!sender.isDestroyed()) sender.send('model:update', requestId, update);
        },
        controller.signal,
      );
    } catch (error) {
      return { error: error.message };
    } finally {
      if (!sender.isDestroyed()) sender.removeListener('destroyed', abort);
    }
  });
}
