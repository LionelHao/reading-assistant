import '../ai/observability/bootstrap.ts';
import { join } from 'node:path';
import { configureModelMetrics } from '../ai/observability/metrics.ts';
import { pilot } from '../icloud-pilot.js';
import { createPortableRag } from '../portable-rag.js';
import { createCloudShelf } from '../icloud-shelf.js';
import { createLibrary } from '../library.js';
import { createDiscussionStore } from '../discussion-store.js';
import { createDiscussions } from '../discussion.js';
import { createDiscussionTelemetry } from '../discussion-telemetry.ts';
import { createShelfSearch } from '../shelf-search.js';
import { createChapterStudy } from '../chapter-study.js';
import { createProjectSearch } from '../project-search.js';
import { createArchiveSync } from '../archive-sync.js';
import { createGitHubPublisher } from '../github-publisher.js';
import { suggestArchive } from '../archive-agent.js';
import { createModelSettings } from '../model-settings.ts';

/** All persistent roots and host callbacks enter through this composition root. */
export function createServices({ home, cloudRoot, secureStorage, cloudChanged }) {
  configureModelMetrics(join(home, 'telemetry'));
  const modelSettings = createModelSettings(join(home, 'model-settings.enc'), secureStorage);
  const library = createLibrary(join(home, 'library'));
  const shelf = createShelfSearch(join(home, 'indexes', 'shelf.sqlite3'), library);
  const chapterStudy = createChapterStudy(join(home, 'indexes', 'chapter-study.sqlite3'), library, shelf);
  const projects = createProjectSearch(join(home, 'indexes', 'dev-brain.sqlite3'));
  const discussionStore = createDiscussionStore(join(home, 'discussions'));
  const telemetry = createDiscussionTelemetry(join(home, 'telemetry', 'discussion-traces.jsonl'));
  const sync = createArchiveSync({
    excludedDocument: pilot.document,
    database: join(home, 'sync', 'queue.sqlite3'),
    library,
    publisher: createGitHubPublisher(),
    projects,
    discussionStore,
  });
  const portable = createPortableRag(library, projects);
  const cloudShelf = createCloudShelf(cloudRoot, library, discussionStore, cloudChanged, portable);
  const refreshCloud = () => {
    void cloudShelf.refresh().catch(() => {});
  };
  const cloudTimer = setInterval(refreshCloud, 15000);
  refreshCloud();
  const discussions = createDiscussions({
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
  void shelf.refresh().catch(() => {});
  void projects.refresh();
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
    if (!result.duplicate) void shelf.refresh().catch(() => {});
    sync.enqueueDocument(result.item.id);
    refreshCloud();
    return result;
  }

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
    clearInterval(cloudTimer);
    projects.close();
  }
  return {
    library,
    modelSettings,
    telemetry,
    chapterStudy,
    shelf,
    projects,
    cloudShelf,
    discussions,
    sync,
    checkGitHub,
    indexNew,
    close,
  };
}
