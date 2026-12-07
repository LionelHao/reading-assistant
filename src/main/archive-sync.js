import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { discussionArchive, documentArchive } from './archive-format.js';
import { distillViewpoint } from './archive-agent.js';

const key = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const initial = { enabled: false, project: '', projects: [] };

/** 配置与队列保存在本机，写入只能由配置好的工作器执行。 */
export function createArchiveSync({ database, library, publisher, projects, distill = distillViewpoint }) {
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(database);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT);
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, project TEXT NOT NULL, document TEXT NOT NULL,
      payload TEXT NOT NULL, status TEXT NOT NULL, receipt TEXT, error TEXT, created TEXT NOT NULL
    );
    UPDATE jobs SET status='queued' WHERE status='working';
  `);
  let worker;

  /** 读取当前同步目的和已核对的项目。 */
  function settings() {
    const row = db.prepare('SELECT data FROM settings WHERE id=1').get();
    return row ? JSON.parse(row.data) : { ...initial };
  }

  /** 单条事务持久化连接配置。 */
  function saveSettings(value) {
    db.prepare('INSERT OR REPLACE INTO settings VALUES(1,?)').run(JSON.stringify(value));
  }

  /** 显示最近的任务、发布链接和需要重试的状态，不返回归档快照正文。 */
  function status(focus) {
    const fields = 'id,kind,project,status,error,receipt,created';
    const rows = db.prepare(`SELECT ${fields} FROM jobs ORDER BY rowid DESC LIMIT 40`).all();
    if (typeof focus === 'string' && !rows.some(row => row.id === focus)) {
      const row = db.prepare(`SELECT ${fields} FROM jobs WHERE id=?`).get(focus);
      if (row) rows.push(row);
    }
    return { ...settings(), jobs: rows.map(job => ({ ...job, receipt: job.receipt ? JSON.parse(job.receipt) : null })) };
  }

  /** 读取 GitHub 当前私有项目列表，只有显式开启时才授权全库文本同步。 */
  async function configure(enabled, project) {
    if (enabled !== true) {
      saveSettings({ ...settings(), enabled: false });
      return status();
    }
    const scope = typeof project === 'string' ? project : '';
    const remote = await publisher.snapshot();
    if (scope && !remote.projects.includes(scope)) throw new Error('所选项目已不存在，请重新选择。');
    saveSettings({ enabled: true, project: scope, projects: remote.projects, checkedSha: remote.sha });
    const { items } = await library.list();
    for (const item of items) enqueueDocument(item.id);
    run();
    return status();
  }

  /** 更新可选项目和规则版本，此操作不改变同步授权。 */
  async function refreshProjects() {
    const remote = await publisher.snapshot();
    saveSettings({ ...settings(), projects: remote.projects, checkedSha: remote.sha });
    return status();
  }

  /** 按约定给导入的版本建立唯一同步任务。 */
  function enqueueDocument(id) {
    const config = settings();
    if (!config.enabled) return;
    db.prepare("INSERT OR IGNORE INTO jobs VALUES(?,'document',?,?,?,'queued',NULL,NULL,?)")
      .run(key(['document', id]), config.project, id, '{}', new Date().toISOString());
    run();
  }

  /** 同意后立即冻结目标项目、选区和消息列表；同一范围重试命中原记录。 */
  function approve(snapshot) {
    const config = settings();
    if (!config.enabled) throw new Error('请先连接并启用知识库同步。');
    if (!config.projects.includes(snapshot.project)) throw new Error('请选择一个知识库项目。');
    const id = key(['archive', snapshot.sessionId, snapshot.through, snapshot.project]);
    db.prepare("INSERT OR IGNORE INTO jobs VALUES(?,'archive',?,?,?,'queued',NULL,NULL,?)")
      .run(id, snapshot.project, snapshot.document, JSON.stringify(snapshot), new Date().toISOString());
    run();
    return id;
  }

  /** 重新核对失败和待合入项，同一份快照和已生成观点继续使用。 */
  function retry() {
    db.prepare("UPDATE jobs SET status='queued',error=NULL WHERE status IN ('failed','review')").run();
    run();
    return status();
  }

  /** 顺序执行待同步文件和已获授权的归档，网络恢复后可按同一任务续跑。 */
  function run() {
    if (worker || !settings().enabled) return worker;
    worker = Promise.resolve().then(async () => {
      const next = db.prepare("SELECT * FROM jobs WHERE status='queued' ORDER BY rowid LIMIT 1");
      while (settings().enabled) {
        const job = next.get();
        if (!job) break;
        db.prepare("UPDATE jobs SET status='working',error=NULL WHERE id=?").run(job.id);
        try {
          const alreadyPublished = job.kind === 'archive' && db.prepare(
            "SELECT project FROM jobs WHERE kind='document' AND document=? AND status='published'",
          ).get(job.document);
          const source = await documentArchive(library, job.document, alreadyPublished?.project ?? job.project);
          if (alreadyPublished) source.files = [];
          let files = source.files;
          let headline = '阅读助理：同步导入资料';
          if (job.kind === 'archive') {
            const snapshot = JSON.parse(job.payload);
            if (!snapshot.viewpoint) {
              snapshot.viewpoint = await distill(snapshot);
              db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(snapshot), job.id);
            }
            files = discussionArchive(snapshot, source, snapshot.viewpoint, job.id).files;
            headline = '阅读助理：归档已授权的讨论和观点';
          }
          if (!settings().enabled) {
            db.prepare("UPDATE jobs SET status='queued' WHERE id=?").run(job.id);
            break;
          }
          const references = alreadyPublished ? [source.note, source.text] : [];
          const result = await publisher.publish({ files, references, headline, project: job.project, jobId: job.id });
          db.prepare('UPDATE jobs SET status=?,receipt=? WHERE id=?').run(result.status, JSON.stringify(result), job.id);
          if (result.status === 'published') void projects?.refresh(true);
        } catch (error) {
          db.prepare("UPDATE jobs SET status='failed',error=? WHERE id=?")
            .run(error.message || '同步失败，可重试。', job.id);
        }
      }
    }).finally(() => { worker = undefined; });
    return worker;
  }

  return { status, configure, refreshProjects, enqueueDocument, approve, retry, run };
}
