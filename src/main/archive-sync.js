import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { booksFolder, discussionArchive, discussionFilesToRemove, discussionRecord, documentArchive, viewpointsFolder } from './archive-format.js';
import { distillViewpoint } from './archive-agent.js';

const key = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const bookJobId = id => key(['document', 'areas', id]);
const deletionJobId = id => key(['discussion-delete', id]);

// 逐轮发布与获准提炼都只冻结可传输的引用。保留正文里的原编号，不能给其余来源重新编号。
function publicationTurn(turn) {
  if (!Array.isArray(turn.sources)) return turn;
  const sources = turn.sources.filter(source => !source?.memory && !source?.localOnly);
  return sources.length === turn.sources.length ? turn : { ...turn, sources, requiresLocalReview: true };
}

/** 配置与队列保存在本机，写入只能由配置好的工作器执行。 */
export function createArchiveSync({ database, library, publisher, projects, discussionStore, excludedDocument, distill = distillViewpoint }) {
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
  const removing = new Set();
  const localOnly = id => library?.isLocalOnly?.(id) === true;
  const deletion = db.prepare("SELECT id FROM jobs WHERE id=? AND kind='discussion-delete'");

  /** 读取同步开关和已核对的知识库项目。 */
  function settings() {
    const row = db.prepare('SELECT data FROM settings WHERE id=1').get();
    const { enabled = false, projects = [], checkedSha } = row ? JSON.parse(row.data) : {};
    return { enabled, projects, checkedSha };
  }

  /** 单条事务持久化连接配置。 */
  function saveSettings(value) {
    db.prepare('INSERT OR REPLACE INTO settings VALUES(1,?)').run(JSON.stringify(value));
  }

  /** 显示最近的任务、发布链接和需要重试的状态，不返回归档快照正文。 */
  function status(focus) {
    const fields = `id,kind,project,status,error,receipt,created,json_extract(payload,'$.layout') AS layout,
      json_extract(payload,'$.remote') AS remote`;
    const rows = db.prepare(`SELECT ${fields} FROM jobs WHERE status<>'superseded'
      ORDER BY (kind='discussion-delete' AND status<>'published') DESC, rowid DESC LIMIT 40`).all();
    if (typeof focus === 'string' && !rows.some(row => row.id === focus)) {
      const row = db.prepare(`SELECT ${fields} FROM jobs WHERE id=?`).get(focus);
      if (row) rows.push(row);
    }
    return {
      ...settings(), repository: publisher.repository, booksFolder, viewpointsFolder,
      jobs: rows.map(job => ({ ...job, receipt: job.receipt ? JSON.parse(job.receipt) : null })),
    };
  }

  /** 读取 GitHub 当前私有项目列表，只有显式开启时才授权全库文本同步。 */
  async function configure(enabled) {
    if (enabled !== true) {
      saveSettings({ ...settings(), enabled: false });
      return status();
    }
    const remote = await publisher.snapshot();
    saveSettings({ enabled: true, projects: remote.projects, checkedSha: remote.sha });
    await start();
    return status();
  }

  /** 更新可选项目和规则版本，此操作不改变同步授权。 */
  async function refreshProjects() {
    const remote = await publisher.snapshot();
    saveSettings({ ...settings(), projects: remote.projects, checkedSha: remote.sha });
    return status();
  }

  /** 给正在使用的书架补齐新目录，同时保留历史发布回执。 */
  async function start() {
    if (settings().enabled) {
      const { items } = await library.list();
      for (const item of items) queueBook(item.id);
      const available = new Set(items.map(item => item.id));
      for (const session of await (discussionStore?.all() || [])) {
        if (available.has(session.document)) session.turns.forEach((turn, index) => queueDiscussion(session, turn, index));
      }
    }
    run();
  }

  function queueBook(id) {
    if (id === excludedDocument || localOnly(id)) return;
    const jobId = bookJobId(id);
    db.exec('BEGIN');
    try {
      db.prepare("INSERT OR IGNORE INTO jobs VALUES(?,'document','',?,?,'queued',NULL,NULL,?)")
        .run(jobId, id, JSON.stringify({ layout: 'areas' }), new Date().toISOString());
      db.prepare(`UPDATE jobs SET status='superseded' WHERE document=? AND kind='document' AND id<>?
        AND status IN ('queued','failed')`).run(id, jobId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 为导入版本创建唯一的书籍同步任务。 */
  function enqueueDocument(id) {
    if (!settings().enabled) return;
    queueBook(id);
    run();
  }

  // A Feishu receipt must follow this version's job, even outside the 40 recent jobs.
  function documentStatus(id) {
    const row = db.prepare('SELECT status,receipt FROM jobs WHERE id=?').get(bookJobId(id));
    if (row?.status === 'published') {
      const receipt = JSON.parse(row.receipt);
      const note = receipt?.files?.find(file => file.path.endsWith('/资料.md'));
      return { state: 'published', url: note?.url || receipt?.url };
    }
    if (id === excludedDocument || localOnly(id) || !settings().enabled) return { state: 'disabled' };
    if (row?.status === 'failed' || row?.status === 'review') return { state: row.status };
    return { state: 'pending' };
  }

  function queueDiscussion(session, turn, index) {
    if (session.document === excludedDocument || localOnly(session.document)) return;
    if (!turn.question || turn.state === 'streaming' || removing.has(session.document) || deletion.get(deletionJobId(session.id))) return;
    const id = key(['discussion', session.id, turn.id]);
    const payload = { layout: 'areas', sessionId: session.id, document: session.document, anchor: session.anchor,
      createdAt: session.createdAt, turn: publicationTurn(turn), index };
    db.prepare("INSERT OR IGNORE INTO jobs VALUES(?,'discussion','',?,?,'queued',NULL,NULL,?)")
      .run(id, session.document, JSON.stringify(payload), new Date().toISOString());
  }

  function enqueueDiscussion(session, turn) {
    if (!settings().enabled) return;
    queueDiscussion(session, turn, session.turns.findIndex(record => record.id === turn.id));
    run();
  }

  /** 返回应用提炼的观点和可用于原文导航的已授权选区。 */
  function viewpoints() {
    return db.prepare(`SELECT id,document,payload,status,receipt,created FROM jobs
      WHERE kind='archive' AND json_type(payload,'$.viewpoint')='object' ORDER BY rowid DESC`).all().map(row => {
      const { viewpoint, anchor, sessionId, documentTitle } = JSON.parse(row.payload);
      const receipt = row.receipt ? JSON.parse(row.receipt) : null;
      const url = receipt?.files?.find(file => file.path.includes('/观点/') && file.path.endsWith('.md'))?.url;
      return { id: row.id, document: row.document, documentTitle, title: viewpoint.title, markdown: viewpoint.markdown,
        anchor, sessionId, status: row.status, created: row.created, url };
    });
  }

  // Only the local host can join a successfully distilled snapshot to the
  // published per-turn record. Never project model prose, replies or anchors.
  function researchTurns() {
    return db.prepare(`WITH approved AS (
      SELECT DISTINCT j.document AS document, json_extract(j.payload,'$.sessionId') AS session,
        t.key+1 AS round, json_extract(t.value,'$.id') AS token, json_extract(t.value,'$.question') AS question,
        json_extract(t.value,'$.createdAt') AS date
      FROM jobs j, json_each(j.payload,'$.turns') t
      WHERE j.kind='archive' AND json_type(j.payload,'$.viewpoint')='object'
        AND json_extract(j.payload,'$.through')=json_extract(j.payload,'$.turns[#-1].id')
        AND json_extract(t.value,'$.state')='complete' AND json_extract(t.value,'$.action') IS NULL)
      SELECT a.*, json_extract(d.receipt,'$.files') AS files
      FROM jobs d JOIN approved a ON a.document=d.document AND a.session=json_extract(d.payload,'$.sessionId')
        AND a.token=json_extract(d.payload,'$.turn.id') AND a.round=json_extract(d.payload,'$.index')+1
      WHERE d.kind='discussion' AND d.status='published' AND a.question=json_extract(d.payload,'$.turn.question')
        AND a.date=json_extract(d.payload,'$.turn.createdAt')
        AND CASE WHEN json_valid(d.receipt) THEN json_type(d.receipt,'$.files')='array' ELSE 0 END
      ORDER BY d.rowid DESC`).all().map(row => ({ ...row, files: JSON.parse(row.files || '[]') }));
  }

  /** 移除本机资料时撤销尚未发出的全文同步，保留已授权归档和发布回执。 */
  async function removeDocument(id, remove) {
    const pending = db.prepare(`SELECT 1 FROM jobs WHERE document=? AND kind<>'discussion-delete' AND
      (status='working' OR (kind='archive' AND status IN ('queued','failed','review'))) LIMIT 1`).get(id);
    if (pending || removing.has(id)) {
      throw new Error('这份资料有正在同步或尚未完成的授权归档。请先在「知识库同步」查看进度。');
    }
    removing.add(id);
    try {
      await remove();
      db.prepare("DELETE FROM jobs WHERE document=? AND kind IN ('document','discussion') AND status IN ('queued','failed')").run(id);
    } finally {
      removing.delete(id);
      run();
    }
  }

  /** 先持久化删除任务并撤销所有旧同步，再移除本机文件。重启后工作器可以继续。 */
  async function removeDiscussion(sessionId) {
    const id = deletionJobId(sessionId);
    try {
      await discussionStore.remove(sessionId, session => {
        if (localOnly(session.document) || deletion.get(id) || (session.anchor.highlighted && !session.turns.length)) return;
        const scope = "document=? AND kind IN ('discussion','archive') AND json_extract(payload,'$.sessionId')=?";
        db.exec('BEGIN');
        try {
          const related = db.prepare(`SELECT id,kind,project FROM jobs WHERE ${scope}`).all(session.document, sessionId);
          const archiveIds = related.filter(job => job.kind === 'archive').map(({ id, project }) => ({ id, project }));
          if (session.proposal?.jobId && !archiveIds.some(job => job.id === session.proposal.jobId)) {
            archiveIds.push({ id: session.proposal.jobId, project: session.proposal.project });
          }
          const uploadIds = [...new Set([...related.map(job => job.id), ...archiveIds.map(job => job.id)])];
          const remote = settings().enabled || uploadIds.length > 0;
          const payload = { sessionId, layout: 'areas', archiveIds, uploadIds, remote };
          db.prepare("INSERT INTO jobs VALUES(?,'discussion-delete','',?,?,'queued',NULL,NULL,?)")
            .run(id, session.document, JSON.stringify(payload), new Date().toISOString());
          db.prepare(`DELETE FROM jobs WHERE ${scope}`).run(session.document, sessionId);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      });
      const job = status(id).jobs.find(job => job.id === id);
      return job ? { jobId: id, remote: Boolean(job.remote) } : {};
    } finally {
      run();
    }
  }

  /** 同意后立即冻结选区和消息列表，同一范围重试命中原记录。 */
  function approve(snapshot) {
    if (localOnly(snapshot.document)) throw new Error('EPUB 暂不支持知识库归档。');
    if (removing.has(snapshot.document)) throw new Error('这份资料正在从书架移除。');
    if (deletion.get(deletionJobId(snapshot.sessionId))) throw new Error('这段讨论已删除。');
    if (!settings().enabled) throw new Error('请先连接并启用知识库同步。');
    const id = key(['archive', 'areas', snapshot.sessionId, snapshot.through]);
    const payload = { ...snapshot, turns: snapshot.turns.map(publicationTurn), layout: 'areas' };
    db.prepare("INSERT OR IGNORE INTO jobs VALUES(?,'archive',?,?,?,'queued',NULL,NULL,?)")
      .run(id, '', snapshot.document, JSON.stringify(payload), new Date().toISOString());
    run();
    return id;
  }

  /** 重新核对失败和待合入项，同一份快照和已生成观点继续使用。 */
  function retry(id) {
    if (typeof id === 'string') {
      db.prepare(`UPDATE jobs SET status='queued',error=NULL WHERE id=? AND kind='discussion-delete'
        AND status IN ('failed','review')`).run(id);
    } else {
      db.prepare("UPDATE jobs SET status='queued',error=NULL WHERE status IN ('failed','review')").run();
    }
    run();
    return status(id);
  }

  /** 顺序执行待同步文件和已获授权的归档，网络恢复后可按同一任务续跑。 */
  function run() {
    if (worker) return worker;
    worker = Promise.resolve().then(async () => {
      const next = db.prepare(`SELECT * FROM jobs WHERE status='queued' AND (? OR kind='discussion-delete')
        ORDER BY (kind='discussion-delete') DESC, rowid`);
      while (true) {
        const job = next.iterate(Number(settings().enabled)).find(job =>
          job.kind === 'discussion-delete' || !removing.has(job.document));
        if (!job) break;
        db.prepare("UPDATE jobs SET status='working',error=NULL WHERE id=?").run(job.id);
        try {
          const payload = JSON.parse(job.payload);
          // 旧任务可能在过滤前已入队。重试前先移除本机引用，沿用冻结范围、任务 ID 和已生成的观点。
          if (job.kind === 'discussion' || job.kind === 'archive') {
            if (job.kind === 'discussion') payload.turn = publicationTurn(payload.turn);
            else payload.turns = payload.turns.map(publicationTurn);
            const projected = JSON.stringify(payload);
            if (projected !== job.payload)
              db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(projected, job.id);
          }
          if (job.kind === 'discussion-delete') {
            await discussionStore.remove(payload.sessionId);
            const result = payload.remote ? await publisher.removeDiscussion({
              ...payload, document: job.document, jobId: job.id,
            }) : { status: 'published' };
            db.prepare('UPDATE jobs SET status=?,receipt=? WHERE id=?').run(result.status, JSON.stringify(result), job.id);
            if (payload.remote && result.status === 'published') void projects?.refresh(true);
            continue;
          }
          const layout = payload.layout || 'legacy';
          const alreadyPublished = job.kind !== 'document' && (layout === 'areas' ? db.prepare(
            "SELECT project FROM jobs WHERE id=? AND status='published'",
          ).get(bookJobId(job.document)) : db.prepare(`SELECT project FROM jobs WHERE kind='document'
            AND document=? AND status='published' AND json_extract(payload,'$.layout') IS NULL LIMIT 1`).get(job.document));
          const source = await documentArchive(library, job.document, { layout, project: alreadyPublished?.project ?? job.project });
          if (alreadyPublished) source.files = [];
          let files = source.files;
          let headline = '阅读助理：同步导入资料';
          if (job.kind === 'discussion') {
            files = [...source.files, ...discussionRecord(payload, source)];
            headline = '阅读助理：同步书籍讨论记录';
          }
          if (job.kind === 'archive') {
            const snapshot = payload;
            if (!snapshot.viewpoint) {
              snapshot.viewpoint = await distill(snapshot);
              snapshot.documentTitle = source.title;
              db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(snapshot), job.id);
            }
            files = discussionArchive(snapshot, source, snapshot.viewpoint, job.id, layout).files;
            headline = '阅读助理：归档已授权的讨论和观点';
          }
          if (payload.sessionId && deletion.get(deletionJobId(payload.sessionId))) continue;
          if (!settings().enabled) {
            db.prepare("UPDATE jobs SET status='queued' WHERE id=?").run(job.id);
            continue;
          }
          const references = alreadyPublished ? [source.note, source.text] : [];
          const result = await publisher.publish({ files, references, headline, project: job.project, jobId: job.id, layout });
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

  // A remote deletion may still be queued, or the single-direction mirror may lag main.
  function withdrawnPaths(paths) {
    const jobs = db.prepare("SELECT document,payload FROM jobs WHERE kind='discussion-delete'").all();
    return jobs.flatMap(({ document, payload }) => discussionFilesToRemove(paths, {
      ...JSON.parse(payload), document,
    }));
  }

  return { status, configure, refreshProjects, enqueueDocument, documentStatus, enqueueDiscussion, viewpoints, approve, retry, run, start,
    withdrawnPaths, researchTurns, isDiscussionDeleted: sessionId => Boolean(deletion.get(deletionJobId(sessionId))),
    removeDocument, removeDiscussion };
}
