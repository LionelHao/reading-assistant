"""Maintain the reader's SQLite snapshot from the verified dev-brain Git mirror."""
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile

from brainrag import index, source
from brainrag.chunks import blueprint, markdown, terms
import dev_brain_rounds


# Bump after a change to the path policy, splitting, or lexical indexing.
LAYOUT = "mirror-v3"
# The deployed read-only service and independent workflows still compare the
# original preferences file with meta.preferences. The index can cover more
# paths than these readers are allowed to query.
DEFAULT_PREFS = {"daily": False, "inbox": False}
READING_PREFS = {"daily": True, "inbox": True}
ORIGIN = f"https://github.com/{source.REPO}.git"


class SnapshotUnavailable(ValueError):
    """A safe status message, also suitable for the settings panel."""


def validate_preferences(value):
    if not isinstance(value, dict) or set(value) != set(DEFAULT_PREFS) or not all(
        type(flag) is bool for flag in value.values()
    ):
        raise SnapshotUnavailable("知识库目录设置无效。")
    return value


def preferences(db):
    try:
        return validate_preferences(json.loads((db.parent / "dev-brain-preferences.json").read_text(encoding="utf-8")))
    except FileNotFoundError:
        return DEFAULT_PREFS.copy()


def allowed(path, prefs):
    # Publishing a work or syncing a review never grants general note access.
    # Check on reads as well, including older published snapshots.
    if path.startswith(("20-Areas/个人作品/", "20-Areas/阅读/长期问题/", "20-Areas/阅读/思想回顾/")):
        return False
    folder = path.split("/", 1)[0]
    personal = (folder == "Daily" and prefs["daily"]) or (folder == "00-Inbox" and prefs["inbox"])
    if not source.allowed(path, personal):
        return False
    # Queries may only narrow the scope of the chosen reader.
    scope = prefs.get("sources")
    if scope is None:
        return True
    if "/" not in path or "\\" in path or any(p in {"", ".", ".."} for p in path.split("/")):
        return False
    if folder == "Daily":
        return scope["daily"]
    if folder == "00-Inbox":
        return scope["inbox"]
    if re.match(r"^(?:20-Areas|10-Projects/[^/]+)/观点/", path):
        return scope["viewpoints"]
    if re.match(r"^(?:20-Areas/阅读/书籍|10-Projects/[^/]+/讨论)/", path):
        return False
    return scope["work"]


def mirror_root():
    return Path(os.environ.get("DEVBRAIN_MIRROR_PATH") or Path.home() / "vaults/dev-brain")


def git(root, *args):
    return subprocess.run(
        ["git", "--no-replace-objects", "-C", str(root), *args], check=True,
        # Partial clones must not fetch missing objects during local verification.
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": ""},
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60,
    ).stdout


def mirror_head(root):
    if git(root, "remote", "get-url", "origin").decode().strip() != ORIGIN:
        raise SnapshotUnavailable("知识库镜像来源与 dev-brain 不符。")
    sha = git(root, "rev-parse", "--verify", "refs/heads/main^{commit}").decode().strip()
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise SnapshotUnavailable("知识库镜像提交无效。")
    return sha


def entries_at(root, sha, prefs):
    entries = {}
    for item in git(root, "ls-tree", "-rz", sha).split(b"\0"):
        if not item:
            continue
        header, path_bytes = item.split(b"\t", 1)
        mode, kind, oid = header.decode("ascii").split()
        if mode not in ("100644", "100755") or kind != "blob":
            continue
        path = path_bytes.decode("utf-8")
        if allowed(path, prefs):
            entries[path] = oid
    return entries


def connect_readonly(db):
    return sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)


def metadata(db):
    if not db.exists():
        return {}
    with closing(connect_readonly(db)) as conn:
        return dict(conn.execute("SELECT key, value FROM meta"))


def indexed_prefs(meta):
    if "preferences" in meta:
        return validate_preferences(json.loads(meta["preferences"]))
    if meta.get("profile") == "work":
        return DEFAULT_PREFS.copy()
    return None


def indexed_coverage(meta):
    # Older publishers set profile to work or personal on each publication.
    # A rollback therefore cannot leave a stale full-coverage marker behind.
    if meta.get("profile") == "reading":
        return READING_PREFS.copy()
    return indexed_prefs(meta)


def status(db):
    result = dict(mirrorSha=None, indexedSha=None, files=0, chunks=0, preferences=None,
                  indexedPreferences=None, current=False, error=None)
    try:
        meta = metadata(db)
        result.update(indexedSha=meta.get("sha"), files=int(meta.get("files", 0)),
                      chunks=int(meta.get("chunks", 0)), indexedPreferences=indexed_coverage(meta))
        result["preferences"] = READING_PREFS.copy()
        legacy = preferences(db)
        result["mirrorSha"] = mirror_head(mirror_root())
        if db.with_suffix(".error").exists():
            result["error"] = LAST_ERRORS.get(db.with_suffix(".error").read_text(encoding="ascii"), LAST_ERRORS["index"])
        result["current"] = (not result["error"] and meta.get("format") == index.FORMAT
                             and meta.get("layout") == LAYOUT and result["indexedSha"] == result["mirrorSha"]
                             and indexed_prefs(meta) == legacy
                             and result["indexedPreferences"] == result["preferences"])
    except SnapshotUnavailable as error:
        result["error"] = str(error)
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError):
        result["error"] = "暂时无法读取知识库镜像、设置或索引。"
    return result


def require_scope(db, meta):
    if indexed_prefs(meta) != preferences(db) or meta["sha"] != mirror_head(mirror_root()):
        raise SnapshotUnavailable("知识库范围或镜像版本已变化，正在等待索引更新。")


def verify_source(root, sha):
    if mirror_head(root) != sha or source.head() != sha:
        raise SnapshotUnavailable("镜像与 GitHub main 版本不同，正在等待镜像刷新。")


@contextmanager
def local_snapshot(db, sources, *, require_current=False):
    """Read one published revision. Freshness can lapse, authorization cannot."""
    root = mirror_root()
    mirror = mirror_head(root)
    prefs = preferences(db)
    with closing(connect_readonly(db)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        meta = dict(conn.execute("SELECT key, value FROM meta"))
        if (meta.get("format") != index.FORMAT or meta.get("layout") not in (LAYOUT, "mirror-v2", "mirror-v1")
                or not re.fullmatch(r"[0-9a-f]{40}", meta.get("sha", ""))
                or indexed_prefs(meta) != prefs):
            raise SnapshotUnavailable("本地副本格式或授权范围已变化。")
        coverage = indexed_coverage(meta)
        if sources is not None and any(sources[key] and not coverage[key] for key in READING_PREFS):
            raise SnapshotUnavailable("日记或收件箱尚未完成索引。")
        # Remote reads do not need a change list. Reject old revisions before listing
        # the Git tree and leave the full file manifest inside SQLite.
        if require_current:
            if (meta["layout"] != LAYOUT or mirror != meta["sha"] or not meta.get("synced_at")
                    or db.with_suffix(".error").exists()):
                raise SnapshotUnavailable("项目索引需要更新。")
            files = {}
            file_count = conn.execute("SELECT count(*) FROM files").fetchone()[0]
        else:
            files = dict(conn.execute("SELECT path, oid FROM files"))
            file_count = len(files)
        # Some v1 publishers also include a complete manifest. Trust those only after
        # comparing every path and object with the local Git tree at the recorded SHA.
        if meta["layout"] == "mirror-v1" and files != entries_at(root, meta["sha"], coverage):
            raise SnapshotUnavailable("旧版知识库清单与原版本不符。")
        chunks = conn.execute("SELECT count(*) FROM chunks").fetchone()[0]
        if (file_count != int(meta["files"]) or chunks != int(meta["chunks"])
                or chunks != conn.execute("SELECT count(*) FROM ft").fetchone()[0]
                or conn.execute("SELECT 1 FROM chunks WHERE path NOT IN (SELECT path FROM files) LIMIT 1").fetchone()):
            raise SnapshotUnavailable("知识库本地副本不完整。")
        scope = {**(coverage if sources is not None else prefs), "sources": sources}
        # A newer authorized tree may already be local even when indexing its
        # blobs failed. Never read a deleted path or name a denied change.
        current = entries_at(root, mirror, scope) if mirror != meta["sha"] else None
        yield conn, meta, scope, files, current
        if preferences(db) != prefs or mirror_head(root) != mirror:
            raise SnapshotUnavailable("查阅期间知识库范围或镜像已变化。")


def project_tree(root, revision):
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise SnapshotUnavailable("无法核对项目版本。")
    entry = git(root, "ls-tree", revision, "--", "10-Projects")
    match = re.fullmatch(rb"040000 tree ([0-9a-f]{40})\t10-Projects\n", entry)
    if not match:
        raise SnapshotUnavailable("无法核对项目目录。")
    return match[1].decode("ascii")


def remote_project_tree(revision):
    # Read just the root entries at a verified, immutable commit. Never request
    # note content or transmit the reader's question to GitHub.
    try:
        doc = source.api("/git/trees/" + revision)
    except subprocess.SubprocessError as error:
        raise SnapshotUnavailable("无法核对远端项目目录。") from error
    rows = doc.get("tree") if isinstance(doc, dict) and doc.get("truncated") is False else None
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise SnapshotUnavailable("远端目录不完整。")
    entries = [row for row in rows if row.get("path") == "10-Projects"]
    if len(entries) != 1 or entries[0].get("type") != "tree" or entries[0].get("mode") != "040000":
        raise SnapshotUnavailable("无法核对远端项目目录。")
    oid = entries[0].get("sha")
    if not isinstance(oid, str) or not re.fullmatch(r"[0-9a-f]{40}", oid):
        raise SnapshotUnavailable("远端项目目录版本无效。")
    return oid


@contextmanager
def project_snapshot(db):
    """A project-only view may advance its citations across unrelated commits."""
    root = mirror_root()
    mirror = mirror_head(root)
    prefs = preferences(db)
    with closing(connect_readonly(db)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        meta = dict(conn.execute("SELECT key, value FROM meta"))
        if meta.get("format") != index.FORMAT or indexed_prefs(meta) != prefs:
            raise SnapshotUnavailable("项目索引或授权范围已变化。")
        latest = source.head()
        if meta["sha"] != mirror or mirror != latest:
            # A Git tree ID covers all child names, modes and contents, including
            # additions and deletions. Comparing just the selected files is unsafe.
            indexed = project_tree(root, meta["sha"])
            if mirror != meta["sha"] and project_tree(root, mirror) != indexed:
                raise SnapshotUnavailable("本机项目目录已变化，正在等待索引更新。")
            if latest not in {meta["sha"], mirror} and remote_project_tree(latest) != indexed:
                raise SnapshotUnavailable("远端项目目录已变化，正在等待镜像更新。")
        work = {**prefs, "sources": dict(work=True, viewpoints=False, daily=False, inbox=False)}
        conn.create_function("work_allowed", 1, lambda path: allowed(path, work), deterministic=True)
        conn.execute("""CREATE TEMP VIEW chunks AS
                        SELECT rowid, id, path, heading, locator, body FROM main.chunks
                        WHERE path GLOB '10-Projects/*/*' AND work_allowed(path)""")
        yield conn, latest
        if source.head() != latest or mirror_head(root) != mirror or preferences(db) != prefs:
            raise SnapshotUnavailable("查询期间知识库版本或范围已变化。")


def prepare_candidate(conn, db):
    if db.exists():
        with closing(connect_readonly(db)) as old:
            old.backup(conn)
        meta = dict(conn.execute("SELECT key,value FROM meta"))
        if meta.get("format") != index.FORMAT:
            raise SnapshotUnavailable("知识库索引格式与当前检索器不兼容。")
    else:
        conn.executescript("""
            CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE chunks(id TEXT UNIQUE, path TEXT, heading TEXT, locator TEXT, body TEXT, vector BLOB);
            CREATE VIRTUAL TABLE ft USING fts5(title, body);
        """)
    conn.execute("CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, oid TEXT NOT NULL)")
    conn.execute("CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path)")
    dev_brain_rounds.prepare(conn)


def remove_path(conn, path):
    conn.execute("DELETE FROM reading_blocks WHERE path=?", (path,))
    conn.execute("DELETE FROM reading_rounds WHERE path=?", (path,))
    conn.execute("DELETE FROM ft WHERE rowid IN (SELECT rowid FROM chunks WHERE path=?)", (path,))
    conn.execute("DELETE FROM chunks WHERE path=?", (path,))
    conn.execute("DELETE FROM files WHERE path=?", (path,))


def replace_path(conn, root, path, oid):
    # The encoder input is exactly path + heading + body. Line moves within a file may reuse vectors.
    previous = {(heading, body): vector for heading, body, vector in conn.execute(
        "SELECT heading, body, vector FROM chunks WHERE path=? AND vector IS NOT NULL", (path,)
    )}
    remove_path(conn, path)
    raw = git(root, "cat-file", "blob", oid)
    if hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest() != oid:
        raise SnapshotUnavailable("知识库文档内容与已核实的版本不一致。")
    text = raw.decode("utf-8-sig")
    entry = dev_brain_rounds.register(conn, path, raw)
    blocks = blueprint(text) if path.endswith(".html") else markdown(text)
    for ordinal, (heading, loc, body) in enumerate(blocks):
        if not body.strip():
            continue
        key = hashlib.sha256(f"{oid}\0{path}\0{ordinal}".encode()).hexdigest()
        row = conn.execute("INSERT INTO chunks VALUES(?,?,?,?,?,?)",
                           (key, path, heading, loc, body, previous.get((heading, body))))
        if entry and (role := entry.role(heading, loc)):
            conn.execute("INSERT INTO reading_blocks VALUES(?,?,?)", (key, path, role))
        conn.execute("INSERT INTO ft(rowid,title,body) VALUES(?,?,?)",
                     (row.lastrowid, " ".join(terms(path + " " + heading)), " ".join(terms(body))))
    conn.execute("INSERT INTO files VALUES(?,?)", (path, oid))


def embed_missing(conn, digest):
    if not digest:
        return 0
    count = 0
    while rows := conn.execute(
        "SELECT rowid,path,heading,body FROM chunks WHERE vector IS NULL ORDER BY rowid LIMIT 16"
    ).fetchall():
        vectors = index.embed(["\n".join(row[1:]) for row in rows])
        conn.executemany("UPDATE chunks SET vector=? WHERE rowid=?",
                         [(vector.tobytes(), row[0]) for row, vector in zip(rows, vectors, strict=True)])
        count += len(rows)
    if index.model_digest() != digest:
        raise SnapshotUnavailable("本机向量模型发生变化，稍后重新建立索引。")
    return count


def update_candidate(conn, root, sha, prefs, meta, digest):
    cached_digest = meta.get("cached_model_digest", meta.get("model_digest", ""))
    if digest and digest != cached_digest:
        conn.execute("UPDATE chunks SET vector=NULL")
    entries = entries_at(root, sha, READING_PREFS)
    files = dict(conn.execute("SELECT path,oid FROM files"))
    if meta.get("layout") not in (LAYOUT, "mirror-v2"):
        # Legacy indexes lack a manifest. Reparse once, keeping exact encoder input matches.
        files = {row[0]: None for row in conn.execute("SELECT DISTINCT path FROM chunks UNION SELECT path FROM files")}
    removed = files.keys() - entries.keys()
    changed = [path for path, oid in entries.items() if files.get(path) != oid]
    for path in removed:
        remove_path(conn, path)
    for path in changed:
        replace_path(conn, root, path, entries[path])
    embedded = embed_missing(conn, digest)
    chunks = conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
    updated = dict(sha=sha, files=str(len(entries)), chunks=str(chunks), format=index.FORMAT,
                   layout=LAYOUT, preferences=json.dumps(prefs, sort_keys=True),
                   profile="reading",
                   model_digest=digest, cached_model_digest=digest or cached_digest)
    conn.executemany("INSERT OR REPLACE INTO meta VALUES(?,?)", updated.items())
    conn.commit()
    if conn.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
        raise SnapshotUnavailable("知识库候选索引完整性检查失败。")
    return dict(changedFiles=len(changed), removedFiles=len(removed), embeddedChunks=embedded)


LAST_ERRORS = {
    "source": "上次更新未能核实 GitHub 私库或镜像版本。",
    "model": "上次更新时本机向量服务不可用。",
    "index": "上次更新未能读取资料或完成索引，已保留原索引。",
    "scope": "更新期间知识库范围发生变化，正在等待重试。",
}


def error_code(error):
    if isinstance(error, subprocess.CalledProcessError) or (
        isinstance(error, SnapshotUnavailable) and "镜像" in str(error)
    ):
        return "source"
    if isinstance(error, SnapshotUnavailable) and "范围" in str(error):
        return "scope"
    if isinstance(error, ConnectionError):
        return "model"
    return "index"


def clean_interrupted(db):
    # The writer lock proves prior writers for this database have stopped. A killed worker
    # can leave exactly the SQLite files below in its private staging directory.
    for folder in db.parent.glob(f".{db.name}.candidate-*"):
        if folder.is_symlink() or not folder.is_dir():
            continue
        files = list(folder.iterdir())
        if all(p.is_file() and not p.is_symlink() and p.name in
               {"index.sqlite3", "index.sqlite3-journal", "index.sqlite3-wal", "index.sqlite3-shm"} for p in files):
            for p in files:
                p.unlink()
            folder.rmdir()


def refresh_locked(db, poll):
    root = mirror_root()
    sha, prefs, meta = mirror_head(root), preferences(db), metadata(db)
    try:
        digest = index.model_digest()
    except (OSError, ValueError):
        digest = ""
    if ((poll or meta.get("synced_at")) and meta.get("layout") == LAYOUT and meta.get("format") == index.FORMAT
            and meta["sha"] == sha and indexed_coverage(meta) == READING_PREFS and
            indexed_prefs(meta) == prefs and meta["model_digest"] == digest):
        if not poll:
            verify_source(root, sha)
        # An unchanged poll does not establish a new sync time. A legacy copy
        # without one must pass a full refresh before we can report it.
        return dict(changedFiles=0, removedFiles=0, embeddedChunks=0)
    verify_source(root, sha)
    with tempfile.TemporaryDirectory(dir=db.parent, prefix=f".{db.name}.candidate-") as temp:
        candidate = Path(temp) / "index.sqlite3"
        candidate.touch(mode=0o600)
        with closing(sqlite3.connect(candidate)) as conn:
            prepare_candidate(conn, db)
            stats = update_candidate(conn, root, sha, prefs, meta, digest)
            verify_source(root, sha)
            if preferences(db) != prefs:
                raise SnapshotUnavailable("更新期间知识库范围已变化，稍后重新建立索引。")
            synced = datetime.now(timezone.utc).isoformat(timespec="seconds")
            conn.execute("INSERT OR REPLACE INTO meta VALUES('synced_at', ?)", (synced,))
            conn.commit()
        os.replace(candidate, db)
    return stats


def refresh(db, poll=False):
    db.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    error_file = db.with_suffix(".error")
    with db.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        clean_interrupted(db)
        try:
            stats = refresh_locked(db, poll and not error_file.exists())
        except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError, KeyError, TypeError) as error:
            error_file.write_text(error_code(error), encoding="ascii")
            raise
        error_file.unlink(missing_ok=True)
        return {**status(db), **stats}
