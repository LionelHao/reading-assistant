import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { publicWebUrl } from './public-web-url.js';
import { isWeChatVerificationUrl, weChatArticleUrl } from './web-import.js';

const schema = readFileSync(new URL('./feishu-inbox.sql', import.meta.url), 'utf8');
const leaseMs = 45_000;
const retryDelays = [30_000, 120_000];

function indexState(progress, expired) {
  if (progress?.total && progress.keywords === progress.total) {
    if (progress.indexed === progress.total) return 'ready';
    if (expired || ['offline', 'partial'].includes(progress.state)) return 'keywords';
  }
  return expired || ['failed', 'empty'].includes(progress?.state) ? 'failed' : 'pending';
}

async function readBack(library, id) {
  const { items } = await library.list();
  if (!items.some(item => item.id === id)) throw new Error('书架没有找到该资料。');
  const { item, body } = await library.text(id);
  if (item.id !== id || item.kind !== 'web' || isWeChatVerificationUrl(item.finalUrl)
      || !body.html?.trim() || !(body.text?.trim() || /<img\b[^>]*\bsrc=/i.test(body.html))) {
    throw new Error('无法确认网页正文。');
  }
  return item;
}

/** Only the desktop owns the library. The bot writes requests and reads receipts. */
export function createFeishuInbox({ database, library, indexNew, shelfStatus, sync, cloudShelf, changed }) {
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(database);
  chmodSync(database, 0o600);
  db.exec('PRAGMA busy_timeout=1500;');
  db.exec(schema);
  let timer;
  let busy = false;
  let closed = false;
  const leases = new Set();

  const claim = db.prepare(
    "UPDATE shelf_imports SET state='running', lease=?, next_ms=?, updated_ms=?, attempts=attempts+1 " +
    'WHERE mid=? AND position=? AND state=? AND next_ms=? RETURNING *'
  );
  const release = db.prepare(
    'UPDATE shelf_imports SET state=?, updated_ms=?, next_ms=?, lease=NULL WHERE lease=?'
  );
  const complete = db.prepare(
    "UPDATE shelf_imports SET state='ready', lease=NULL, updated_ms=?, next_ms=?, " +
    "document=?,title=?,duplicate=?,search_state='pending',github_state='pending',cloud_state='pending' WHERE lease=?"
  );
  const statusRows = db.prepare(
    "SELECT * FROM shelf_imports WHERE state='ready' AND " +
    "(search_state='pending' OR github_state='pending' OR cloud_state='pending')"
  );

  // An import can complete before embeddings, a GitHub commit or a cloud snapshot.
  // Only update the receipt; a background failure must never re-import the page.
  function refreshReceipts() {
    const rows = statusRows.all();
    if (!rows.length) return;
    const { documents } = shelfStatus();
    for (const row of rows) {
      const now = Date.now();
      const expired = row.next_ms <= now;
      const search = indexState(documents[row.document], expired);
      const github = sync.documentStatus(row.document);
      const cloud = cloudShelf.hasArticle(row.document) ? 'catalogued' : expired ? 'failed' : 'pending';
      if (search === row.search_state && github.state === row.github_state && cloud === row.cloud_state) continue;
      db.prepare('UPDATE shelf_imports SET search_state=?,github_state=?,github_url=?,cloud_state=?,updated_ms=? ' +
        "WHERE mid=? AND position=? AND state='ready'")
        .run(search, github.state, github.url ?? null, cloud, now, row.mid, row.position);
    }
  }

  function notify() {
    if (closed) return;
    try {
      changed();
    } catch {
      console.warn('飞书导入结果已保留，窗口待刷新。');
    }
  }

  async function importPage(row, verify) {
    const url = publicWebUrl(row.url).href;
    if (isWeChatVerificationUrl(url)) throw new Error('需要微信文章原始链接。');
    // A retry after a crash or a previous external import may already have a
    // readable copy. Reuse it and run the same post-import work as a manual add.
    const { items } = await library.list();
    const existing = items.find(item => item.kind === 'web' && (item.source === url || item.finalUrl === url));
    if (existing) {
      await readBack(library, existing.id);
      return { item: existing, duplicate: true };
    }
    if (row.state === 'verification') {
      const article = await verify(weChatArticleUrl(url).href);
      return library.addArticle(article);
    }
    return library.addWeb(url);
  }

  async function processRow(row, verify) {
    const token = randomUUID();
    const now = Date.now();
    const job = claim.get(token, now + leaseMs, now, row.mid, row.position, row.state, row.next_ms);
    if (!job) return;
    leases.add(token);
    const renewal = setInterval(() => {
      if (closed) return;
      try {
        db.prepare('UPDATE shelf_imports SET next_ms=? WHERE lease=?').run(Date.now() + leaseMs, token);
      } catch {
        console.warn('飞书导入任务续期失败，稍后重新核对。');
      }
    }, leaseMs / 3);
    try {
      const result = await importPage(row, verify);
      if (closed || !db.prepare('SELECT 1 FROM shelf_imports WHERE lease=?').get(token)) return;
      const item = await readBack(library, result.item.id);
      if (closed) return;
      await indexNew(result);
      if (closed) return;
      const finished = Date.now();
      complete.run(finished, finished + 120_000, item.id, item.title, Number(result.duplicate), token);
    } catch (error) {
      if (closed) return;
      const delay = retryDelays[job.attempts - 1];
      let state = delay ? 'retry' : 'failed';
      if (error.code === 'WECHAT_VERIFICATION_REQUIRED') {
        try {
          weChatArticleUrl(row.url);
          state = 'verification';
        } catch {
          state = 'failed';
        }
      }
      release.run(state, Date.now(), state === 'retry' ? Date.now() + delay : 0, token);
    } finally {
      clearInterval(renewal);
      leases.delete(token);
      notify();
    }
  }

  async function poll() {
    if (closed || busy) return;
    busy = true;
    try {
      refreshReceipts();
      const row = db.prepare("SELECT * FROM shelf_imports WHERE state IN ('queued','retry','running') " +
        'AND next_ms<=? ORDER BY created_ms,position LIMIT 1').get(Date.now());
      if (row) await processRow(row);
    } finally {
      busy = false;
    }
  }

  function list() {
    return db.prepare("SELECT mid,position,created_ms,url,state FROM shelf_imports " +
      "WHERE state IN ('verification','failed','retry') ORDER BY created_ms,position").all()
      .map(row => ({
        mid: row.mid, position: row.position, createdMs: row.created_ms, state: row.state,
        host: URL.parse(row.url)?.hostname || '网页',
      }));
  }

  async function resume(mid, position, verify) {
    const row = db.prepare("SELECT * FROM shelf_imports WHERE mid=? AND position=? " +
      "AND state IN ('verification','failed','retry')").get(mid, position);
    if (row) await processRow(row, verify);
  }

  function start() {
    if (timer || closed) return;
    const tick = () => void poll().catch(() => console.warn('飞书收件箱暂不可用，将重试。'));
    timer = setInterval(tick, 2_000);
    tick();
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    try {
      for (const lease of leases) release.run('queued', Date.now(), 0, lease);
    } finally {
      db.close();
    }
  }
  return { start, poll, list, resume, close };
}
