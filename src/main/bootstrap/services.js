import '../ai/observability/bootstrap.ts';
import { join } from 'node:path';
import { configureModelMetrics } from '../ai/observability/metrics.ts';
import { pilot } from '../icloud-pilot.js';
import { createPortableRag } from '../portable-rag.js';
import { createCloudShelf } from '../icloud-shelf.js';
import { sourceAccess, highlightService } from './highlights.js';
import { createVault } from './vault.js';
import { createWriting } from './writing.js';
import { createLibrary } from '../library.js';
import { createFeishuInbox } from '../feishu-inbox.js';
import { createDiscussionStore } from '../discussion-store.js';
import { createDiscussionQuality } from '../application/discussion-quality.ts';
import { createQualityFiles } from '../infrastructure/discussion-quality.ts';
import { createReflectionStore } from '../reflection-store.ts';
import { createDiscussions } from '../discussion.js';
import { createDiscussionTelemetry } from '../discussion-telemetry.ts';
import { createShelfSearch } from '../shelf-search.js';
import { localReranker } from '../ai/rag/rerank.ts';
import { createChapterStudy } from '../chapter-study.js';
import { createProjectSearch } from '../project-search.js';
import { createArchiveSync } from '../archive-sync.js';
import { createGitHubPublisher } from '../github-publisher.js';
import { suggestArchive } from '../archive-agent.js';
import { createPublicWebSearch } from '../infrastructure/public-web-search.ts';
import { createModelSettings, webSearchConfiguration } from '../model-settings.ts';
import { prompt, roster } from '../ai/prompts/index.ts';
import { createCompanionRegistry } from '../infrastructure/companion-registry.ts';
import { createCompanionSettings } from '../infrastructure/companion-settings.ts';

/** All persistent roots and host callbacks enter through this composition root. */
export function createServices({ home, desktop, cloudRoot, secureStorage, cloudChanged, inboxChanged }) {
  configureModelMetrics(join(home, 'telemetry'));
  const modelSettings = createModelSettings(join(home, 'model-settings.enc'), secureStorage);
  const companionRegistry = createCompanionRegistry(join(home, 'companions'), roster, prompt);
  const companionSettings = createCompanionSettings(join(home, 'reading-companions.json'), companionRegistry);
  const library = createLibrary(join(home, 'library'), { desktop });
  const shelf = createShelfSearch(join(home, 'indexes', 'shelf.sqlite3'), library, {
    reranker: localReranker,
  });
  const chapterStudy = createChapterStudy(join(home, 'indexes', 'chapter-study.sqlite3'), library, shelf);
  const projects = createProjectSearch(join(home, 'indexes', 'dev-brain.sqlite3'));
  const qualityFiles = createQualityFiles(join(home, 'discussion-quality'));
  const discussionStore = createDiscussionStore(join(home, 'discussions'), {
    removeQuality: qualityFiles.remove,
  });
  const telemetry = createDiscussionTelemetry(join(home, 'telemetry', 'discussion-traces.jsonl'));
  const publisher = createGitHubPublisher();
  const reflections = createReflectionStore(join(home, 'reflection.sqlite3'), publisher);
  const sync = createArchiveSync({
    excludedDocument: pilot.document,
    database: join(home, 'sync', 'queue.sqlite3'),
    library,
    publisher,
    projects,
    discussionStore,
  });
  const vault = createVault({ home, projects, sync, discussionStore });
  const reflectionReady = reflections
    .recoverDeletions(
      async (session) => sync.isDiscussionDeleted(session) || (await discussionStore.wasRemoved(session)),
    )
    .catch(() => {
      // Pending sources stay disabled until the original deletion can be verified.
      console.warn('部分删除记录暂时无法核实，关联讨论已暂停回看。');
    });
  const portable = createPortableRag(library, projects);
  const highlightAccess = sourceAccess({
    chapterStudy,
    library,
    store: discussionStore,
    reflections,
    sync,
    vault,
    getWriting: () => writing,
  });
  const writing = createWriting({
    highlightAccess,
    home,
    library,
    shelf,
    portable,
    projects: projects.forWriting,
    sync,
    publisher,
    companionRegistry,
    modelSettings,
  });
  const quality = createDiscussionQuality(discussionStore, qualityFiles, writing?.qualityRounds);
  // 后续标注写入与补录串行，启动界面无需等待所有历史讨论。
  void qualityFiles.rebuild(discussionStore, writing?.qualityRounds).catch(() => {
    console.warn('本机标注日志尚未更新，请检查存储并重启后再巡查。');
  });
  const cloudShelf = createCloudShelf(cloudRoot, library, discussionStore, cloudChanged, portable);
  const refreshCloud = () => {
    void cloudShelf.refresh().catch(() => {});
  };
  const cloudTimer = setInterval(refreshCloud, 15000);
  refreshCloud();
  const publicWeb = {
    enabled: async () => {
      await modelSettings.ready;
      return webSearchConfiguration().enabled;
    },
    search: createPublicWebSearch({
      proxyCompatibility: () => webSearchConfiguration().proxyCompatibility,
      getApiKey: async () => {
        await modelSettings.ready;
        const { enabled, apiKey } = webSearchConfiguration();
        return enabled ? apiKey : '';
      },
    }),
  };
  const discussions = createDiscussions({
    highlightAccess,
    reflections,
    companionSettings,
    publicWeb,
    library,
    shelf,
    projects,
    sync,
    suggestArchive,
    chapterStudy,
    portable,
    telemetry,
    store: discussionStore,
  });
  const highlights = highlightService({
    home,
    store: discussionStore,
    discussions,
    writing,
    access: highlightAccess,
    companionSettings,
    library,
  });
  let closed = false;
  let retrying;

  // Imports and removals remain successful if a background index refresh fails.
  async function refreshShelf() {
    if (closed) return;
    try {
      await shelf.refresh();
    } catch {
      if (!closed) console.warn('书架索引更新失败，可在书架重试。');
    }
  }

  function shelfStatus() {
    const { total, indexed, mode, books, documents, refreshFailed } = shelf.status();
    return {
      total,
      indexed,
      mode,
      books,
      refreshFailed,
      documents: Object.fromEntries(
        Object.entries(documents).map(([id, { state, total, indexed, keywords }]) => [
          id,
          { state, total, indexed, keywords },
        ]),
      ),
    };
  }

  async function retryShelf() {
    if (closed) throw new Error('书架正在关闭。');
    retrying ??= refreshShelf().finally(() => {
      retrying = undefined;
    });
    await retrying;
    if (closed || shelf.status().refreshFailed) throw new Error('书架索引更新失败，请稍后重试。');
    return shelfStatus();
  }

  void refreshShelf();
  projects.start();
  void discussionStore
    .all()
    .then((sessions) =>
      Promise.allSettled(
        sessions
          .filter((session) => session.turns.some((turn) => turn.state === 'streaming'))
          .map((session) => discussions.get(session.id)),
      ),
    )
    .then(() => sync.start())
    .catch(() => {});

  /** 新资料一旦写入书架，就开始更新本机检索索引。 */
  async function indexNew(operation) {
    const result = await operation;
    if (!result.duplicate) await highlights.restore(result.item.id);
    void refreshShelf();
    sync.enqueueDocument(result.item.id);
    refreshCloud();
    return result;
  }

  const inbox = createFeishuInbox({
    database: join(home, 'imports', 'feishu.sqlite3'),
    library,
    indexNew,
    shelfStatus,
    sync,
    cloudShelf,
    changed: inboxChanged,
  });
  inbox.start();

  async function checkGitHub() {
    try {
      const result = await sync.refreshProjects();
      return { state: 'ready', projects: result.projects.length };
    } catch (error) {
      const state =
        error.code === 'GH_NOT_INSTALLED'
          ? 'missing'
          : error.code === 'GH_NOT_AUTHORIZED'
            ? 'unauthorized'
            : 'unavailable';
      return { state, message: error.message };
    }
  }

  function close() {
    closed = true;
    discussions.reflection?.cancel();
    writing?.close();
    reflections.close();
    inbox.close();
    clearInterval(cloudTimer);
    shelf.close();
    projects.close();
  }
  return {
    highlights,
    vault,
    writing,
    library,
    modelSettings,
    companionSettings,
    companionRegistry,
    telemetry,
    chapterStudy,
    shelf,
    projects,
    cloudShelf,
    discussions,
    quality,
    reflectionReady,
    sync,
    checkGitHub,
    indexNew,
    inbox,
    refreshShelf,
    shelfStatus,
    retryShelf,
    close,
  };
}
