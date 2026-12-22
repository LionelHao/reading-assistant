"""Use the existing dev-brain index contract with a separate app-owned database."""
from array import array
from contextlib import closing, contextmanager
from heapq import nlargest
import json
import os
from pathlib import Path
import re
import subprocess
import sqlite3
import sys

from brainrag import index
import dev_brain_browse as browse
from dev_brain_query_vector import local_query
from dev_brain_questions import EXCERPT_LIMIT, INTERVIEW_REQUEST, question_excerpt, ranked_questions

from dev_brain_index import (SnapshotUnavailable, allowed, connect_readonly, local_snapshot, metadata, mirror_root,
                             preferences, project_snapshot, refresh, require_scope, status, verify_source)


def has_evidence(body):
    """Ignore chunks that contain only Markdown front matter."""
    metadata = re.match(r"\A---[^\S\n]*\n.*?^---[^\S\n]*(?:\n|\Z)", body, re.M | re.S)
    return bool(body[metadata.end():].strip()) if metadata else bool(body.strip())


def resolve_scope(db, query, project, hint, overview, prefs=None):
    """A topic mentioning a project's slug may also have notes outside 10-Projects."""
    with closing(connect_readonly(db)) as conn:
        paths = conn.execute("SELECT DISTINCT path FROM chunks WHERE path LIKE '10-Projects/%'").fetchall()
    known = {}
    for (path,) in paths:
        if prefs is not None and not allowed(path, prefs):
            continue
        parts = path.split("/")
        if (len(parts) == 3 and parts[2] == parts[1] + ".md") or (prefs is not None and len(parts) >= 3):
            known[parts[1].lower()] = parts[1]
    text = (hint or query).lower()
    matches = []
    for slug, name in known.items():
        mention = r"(?<![a-z0-9_-])" + re.escape(slug) + r"(?![a-z0-9_-])"
        if not re.search(mention, text):
            continue
        if (overview or text.strip() == slug or
            re.search(mention + r"\s*(?:项目|的项目主页)|(?:项目|project)\s*[:：]?\s*" + mention, text)):
            matches.append(name)
    if len(matches) == 1:
        return matches[0]
    return known.get(project.lower(), "") if not hint else ""


def reading_evidence(row, sha, limit):
    match = index.evidence(row, sha, full=True)
    return {
        "kind": "project",
        "title": match["heading"] or Path(match["path"]).stem,
        "path": match["path"],
        "locator": match["locator"],
        "url": match["url"],
        "text": match["text"][:limit],
    }


def validate_sources(value):
    keys = {"current", "shelf", "work", "viewpoints", "daily", "inbox"}
    if not isinstance(value, dict) or set(value) != keys or any(type(flag) is not bool for flag in value.values()):
        raise ValueError("Invalid automatic retrieval scope")
    return value


def restrict_snapshot(connection, prefs, current=None):
    # A connection-local view also covers term ranking, interview continuations
    # and homepage injection. The read-only published database is not modified.
    # Discussion recall has its own source checks. Filter raw transcripts
    # before ranking so copies cannot bypass them or displace notes.
    transcripts = re.compile(r"^(?:20-Areas/阅读/书籍/[^/]+|10-Projects/[^/]+)/讨论/")

    def readable(path):
        return (current is None or path in current) and not transcripts.match(path) and allowed(path, prefs)

    connection.create_function("note_allowed", 1, readable, deterministic=True)
    connection.execute("CREATE TEMP VIEW chunks AS SELECT rowid, * FROM main.chunks WHERE note_allowed(path)")


def scoped_ids(connection, query, project, vector, *, lexical=True):
    """Apply the same lexical/vector fusion as brainrag, before each top-40 cutoff."""
    prefix = f"10-Projects/{project}/" if project else ""
    words = sorted(set(index.terms(query))) if lexical else []
    ranking = {}
    if words:
        expr = " OR ".join(f'"{term}"' for term in words)
        rows = connection.execute("""
            SELECT c.rowid FROM ft JOIN chunks c ON c.rowid=ft.rowid
            WHERE ft MATCH ? AND substr(c.path,1,length(?))=? ORDER BY bm25(ft,3,1),c.rowid LIMIT 40
        """, (expr, prefix, prefix))
        ranking = {row[0]: 1 / (60 + rank) for rank, row in enumerate(rows, 1)}
    if vector is not None:
        rows = connection.execute("SELECT rowid,vector FROM chunks WHERE substr(path,1,length(?))=?", (prefix, prefix))
        scores = ((sum(a * b for a, b in zip(vector, array("f", blob), strict=True)), key) for key, blob in rows)
        for rank, (_, key) in enumerate(nlargest(40, scores), 1):
            ranking[key] = ranking.get(key, 0) + 1 / (60 + rank)
    return [connection.execute("SELECT id FROM chunks WHERE rowid=?", (key,)).fetchone()[0]
            for key in sorted(ranking, key=lambda k: (-ranking[k], k))[:10]]


def project_inventory(db, query):
    """Choose one citable work excerpt per project without a global top-k cutoff."""
    if not query.strip() or len(query) > 500:
        raise ValueError("Invalid inventory query")
    with project_snapshot(db) as (connection, revision):
        return inventory_rows(connection, revision, query)


def inventory_rows(connection, revision, query, project=""):
    words = set(index.terms(query))
    best = {}
    prefix = f"10-Projects/{project}/" if project else ""
    rows = connection.execute("""SELECT id, path, heading, locator, body FROM chunks
                                 WHERE path GLOB '10-Projects/*/*' AND substr(path,1,length(?))=?
                                 ORDER BY path, rowid""", (prefix, prefix))
    for row in rows:
        body = row["body"]
        if not has_evidence(body) or re.fullmatch(r"\s*#{1,6}[ \t]+[^\n]*\s*", body):
            continue
        _, name, relative = row["path"].split("/", 2)
        homepage = relative == name + ".md"
        heading = row["heading"].split(" / ")[-1]
        intro = bool(re.search(r"项目是什么|项目介绍|项目简介|项目定位|项目概览|^简介$", heading))
        # Prefer a homepage introduction or its opening paragraph over changelogs.
        # Planned terms break ties for projects with only supporting notes.
        rank = (homepage, intro, homepage and " / " not in row["heading"],
                0 if homepage else len(words.intersection(index.terms(body))))
        if name not in best or rank > best[name][0]:
            best[name] = (rank, row)
    names = sorted(best)
    hits = [reading_evidence(best[name][1], revision, 850) for name in names[:24]]
    result = dict(hits=hits, projectCount=len(names))
    if len(names) > len(hits):
        result["projectIds"] = names
    return result


def evidence_for_query(db, query, project, overview, hint="", sources=None):
    """Return distinct, fixed-version source excerpts for the reader."""
    if not query.strip() or len(query) > 500:
        raise ValueError("Invalid knowledge-base query")
    meta = metadata(db)
    require_scope(db, meta)
    prefs = preferences(db)
    if sources is not None:
        prefs["sources"] = validate_sources(sources)
    overview = overview or bool(re.search(r"项目主页|项目概览|作用和范围|职责|overview|project homepage", hint, re.I))
    project = resolve_scope(db, query, project, hint, overview, prefs if sources is not None else None)
    if INTERVIEW_REQUEST.search(query) or INTERVIEW_REQUEST.search(hint):
        with index.snapshot(db) as (connection, meta):
            require_scope(db, meta)
            restrict_snapshot(connection, prefs)
            ranked = ranked_questions(connection, meta, query, project, prefs)
            results = []
            seen = set()
            for row in ranked:
                key = (row["path"], row["locator"])
                if key in seen:
                    continue
                seen.add(key)
                section = question_excerpt(connection, row)
                hit = reading_evidence(section, meta["sha"], EXCERPT_LIMIT)
                results.append({**hit, "interviewQuestion": True})
                if len(results) == 4:
                    break
            verify_source(mirror_root(), meta["sha"])
            require_scope(db, meta)
            return results

    with index.snapshot(db) as (connection, meta):
        require_scope(db, meta)
        restrict_snapshot(connection, prefs)
        vector = None
        if meta["model_digest"]:
            if index.model_digest() != meta["model_digest"]:
                raise ValueError("Embedding model mismatch")
            vector = index.embed([query])[0]
        results = search_rows(connection, meta["sha"], query, project, overview, vector)
        verify_source(mirror_root(), meta["sha"])
        require_scope(db, meta)
        return results


def search_rows(connection, revision, query, project, overview, vector, *, lexical=True):
    ids = scoped_ids(connection, query, project, vector, lexical=lexical)
    if project and overview:
        homepage = f"10-Projects/{project}/{project}.md"
        rows = connection.execute(
            """SELECT id, body FROM chunks WHERE path=? AND length(body)>60
               ORDER BY (heading LIKE '%项目是什么%' OR heading LIKE '%项目介绍%') DESC, rowid
            """,
            (homepage,),
        )
        intro = next((row["id"] for row in rows if has_evidence(row["body"])), None)
        if intro:
            ids = [intro] + ids
    results = []
    seen_paths = set()
    for chunk_id in ids:
        row = connection.execute("SELECT * FROM chunks WHERE id=?", (chunk_id,)).fetchone()
        if row is None or row["path"] in seen_paths or not has_evidence(row["body"]):
            continue
        results.append(reading_evidence(row, revision, 1000))
        seen_paths.add(row["path"])
        if len(results) == 4:
            break
    return results


def project_title(path, title):
    # The model receives the label; only the host needs the full Git path.
    parts = path.split("/")
    if len(parts) >= 3 and parts[0] == "10-Projects" and parts[1] not in title:
        return f"{parts[1]} · {title}"
    return title


def snapshot_search(db, query, project, overview, sources, inventory, query_embedding):
    """The model chooses the operation and folder. No inference or remote checks here."""
    if (not inventory and not query.strip()) or len(query) > 500:
        raise ValueError("Invalid knowledge-base query")
    if project and (project in {".", ".."} or re.search(r"[/\\\x00-\x1f]", project) or len(project) > 255):
        raise ValueError("Invalid project ID")
    if inventory:
        if project or not sources["work"]:
            raise ValueError("Work permission required for inventory")
        sources = {**sources, "viewpoints": False, "daily": False, "inbox": False}
    if not any(sources[key] for key in ("work", "viewpoints", "daily", "inbox")):
        return dict(hits=[])
    with local_snapshot(db, sources) as (conn, meta, scope, files, current):
        restrict_snapshot(conn, scope, current)
        if inventory:
            result = inventory_rows(conn, meta["sha"], query)
        else:
            vector = local_query(query, meta["model_digest"]) if query_embedding and meta["model_digest"] else None
            hits = search_rows(conn, meta["sha"], query, project, overview, vector)
            if project and sources["work"] and not hits:
                hits = inventory_rows(conn, meta["sha"], query, project)["hits"]
            result = dict(hits=hits)

        for row in result["hits"]:
            row["title"] = project_title(row["path"], row["title"])
        failed = db.with_suffix(".error").exists()
        synced = meta.get("synced_at")
        if failed or current is not None or not synced:
            note = "上次同步失败，未能核对最新资料。" if failed else "仅查阅本地副本。"
            note += f"上次成功同步时间为 {synced}。" if synced else "上次成功同步时间未知。"
            if current is not None:
                paths = {row["path"] for row in result["hits"]}
                folders = {path.split("/")[1] for path in paths} if inventory else set()
                changed = sorted(path for path, oid in current.items() if path in files and files[path] != oid
                                 and (path in paths or (path.startswith("10-Projects/")
                                                       and path.split("/")[1] in folders)))
                note += "本地索引与镜像版本不同。"
                if changed:
                    titles = [project_title(path, Path(path).name) for path in changed[:8]]
                    note += "有更新、可能过时的文档包括 " + "、".join(titles) + "。"
            result["note"] = note
        return result


MOBILE_WORK = dict(work=True, viewpoints=False, daily=False, inbox=False, current=False, shelf=False)
# Keep this in sync with projectFile in the shared offline reader.
PRIVATE_FOLDERS = re.compile(r"讨论|观点|个人观点|日记|收件箱|Daily|00-Inbox|个人作品|写作草稿|草稿|思想回顾|长期问题", re.I)


def mobile_view(conn, projects):
    """Restrict both retrieval lanes and the iCloud export before any top-k cutoff."""
    scope = dict(daily=False, inbox=False, sources=MOBILE_WORK)

    def readable(path):
        parts = path.split("/")
        return (len(parts) >= 3 and parts[0] == "10-Projects"
                and (projects is None or parts[1] in projects)
                and not any(PRIVATE_FOLDERS.fullmatch(part) for part in parts[1:-1])
                and not re.search(r"[\x00-\x1f\x7f-\x9f]", path)
                and allowed(path, scope))

    conn.create_function("mobile_allowed", 1, readable, deterministic=True)
    conn.execute("""CREATE TEMP VIEW chunks AS
                    SELECT rowid, * FROM main.chunks
                    WHERE path GLOB '10-Projects/*/*' AND mobile_allowed(path)""")


@contextmanager
def current_snapshot(db, sources):
    # An open connection can still see a replaced file, including after a
    # model-only update with the same Git revision. Never publish that result.
    before = db.stat()
    with local_snapshot(db, sources, require_current=True) as (conn, meta, scope, _, _):
        yield conn, meta, scope
    after = db.stat()
    if (db.with_suffix(".error").exists() or not os.path.samestat(before, after)
            or before.st_mtime_ns != after.st_mtime_ns or before.st_size != after.st_size):
        raise SnapshotUnavailable("项目索引已更新。")


@contextmanager
def mobile_snapshot(db, projects):
    with current_snapshot(db, MOBILE_WORK) as (conn, meta, _):
        mobile_view(conn, projects)
        yield conn, meta


def snapshot_browse(db, sources, request):
    browse.validate(request, sources)
    with current_snapshot(db, sources) as (conn, meta, scope):
        revision = meta["sha"]
        if request.get("revision", revision) != revision:
            raise SnapshotUnavailable("知识库目录已变化，请重新查阅。")
        restrict_snapshot(conn, scope)
        query = request["query"].strip().casefold()
        if request["op"] == "folders":
            return dict(revision=revision, **browse.folders(conn, query, request["offset"]))
        if request["op"] in ("documents", "names"):
            return dict(revision=revision, **browse.documents(conn, request["folder"], query, request["offset"],
                                                              names_only=request["op"] == "names"))
        rows = browse.select_chunks(conn, request["path"], query)
        # Keep the entire indexed window, including matches in its last 200 characters.
        hits = [reading_evidence(row, revision, 1200) for row in rows]
        for hit in hits:
            hit["title"] = project_title(hit["path"], hit["title"])
        return dict(revision=revision, hits=hits)


def mobile_search(db, request):
    """Use the reader's published Git snapshot. No refresh or remote verification from HTTP."""
    if not isinstance(request, dict) or set(request) not in ({"projects"}, {"projects", "query", "mode"}):
        raise ValueError("Invalid request")
    projects = request["projects"]
    if (not isinstance(projects, list) or len(projects) > 256
            or any(not isinstance(p, str) or not p.strip() or len(p) > 255 or p.startswith(".")
                   or re.search(r"[/\\\x00-\x1f\x7f-\x9f]", p) for p in projects)
            or len(set(projects)) != len(projects)):
        raise ValueError("Invalid projects")
    if "query" in request:
        query, mode = request["query"], request["mode"]
        if (not projects or not isinstance(query, str) or not query.strip() or len(query) > 500
                or mode not in ("keyword", "semantic", "hybrid", "deep")):
            raise ValueError("Invalid search")

    with mobile_snapshot(db, set(projects)) as (conn, meta):
        visible = {row["path"].split("/")[1] for row in conn.execute("SELECT DISTINCT path FROM chunks")}
        result = dict(revision=meta["sha"], updatedAt=meta["synced_at"],
                      projects=[p for p in projects if p in visible])
        if "query" in request:
            if len(visible) != len(projects):
                raise SnapshotUnavailable("项目范围已变化。")
            dense = mode != "keyword"
            vector = local_query(query, meta["model_digest"]) if dense and meta["model_digest"] else None
            hits = search_rows(conn, meta["sha"], query, "", False, vector,
                               lexical=mode != "semantic" or vector is None)
            for hit in hits:
                hit["title"] = project_title(hit["path"], hit["title"])
            result.update(hits=hits, degraded=["model_unavailable"] if dense and vector is None else [])
    return result


def export_projects(database):
    # The mobile snapshot is limited to project notes in the existing application index.
    with mobile_snapshot(database, None) as (conn, meta):
        sha = meta["sha"]
        rows = []
        for row in conn.execute("SELECT * FROM chunks ORDER BY path, rowid"):
            if not has_evidence(row["body"]):
                continue
            source = index.evidence(row, sha, full=True)
            rows.append(dict(kind="project", title=source["heading"] or Path(source["path"]).stem,
                             path=source["path"], locator=source["locator"], url=source["url"], text=source["text"]))
        return dict(revision=sha, rows=rows)


def main(operation, path, *args):
    database = Path(path)
    if operation in {"refresh", "poll"}:
        return refresh(database, poll=operation == "poll")
    if operation == "status":
        return status(database)
    if operation == "export-projects":
        return export_projects(database)
    if operation == "mobile-search" and not args:
        raw = sys.stdin.buffer.read(262145)
        if len(raw) > 262144:
            raise ValueError("Request too large")
        try:
            return mobile_search(database, json.loads(raw))
        except SnapshotUnavailable:
            return dict(error="index_stale")
    if operation == "verify-review" and len(args) == 1:
        from dev_brain_recall import verify_review
        return verify_review(database, json.loads(args[0]))
    if operation == "recall":
        from dev_brain_recall import recall
        if len(args) not in (4, 5):
            raise ValueError("Invalid discussion lookup")
        query, session, explicit, approved, *extra = args
        options = json.loads(extra[0]) if extra else None
        paths = json.loads(approved)
        if (extra and not isinstance(options, dict)) or explicit not in ("true", "false") or not isinstance(paths, list) or len(paths) > 9 or not all(
            isinstance(candidate, str) and len(candidate) <= 600 for candidate in paths
        ):
            raise ValueError("Invalid discussion lookup")
        return recall(database, query, session, explicit == "true", bool(paths), paths, options)
    if operation == "project-inventory" and len(args) == 1:
        return project_inventory(database, args[0])
    if operation == "snapshot-browse" and len(args) == 2:
        return snapshot_browse(database, validate_sources(json.loads(args[0])), json.loads(args[1]))
    if operation == "snapshot-search" and len(args) == 6:
        query, project, overview, sources, inventory, embedding = args
        if any(flag not in ("true", "false") for flag in [overview, inventory, embedding]):
            raise ValueError("Invalid snapshot lookup")
        return snapshot_search(database, query, project, overview == "true", validate_sources(json.loads(sources)),
                               inventory == "true", embedding == "true")
    if operation == "search":
        if not 3 <= len(args) <= 5:
            raise ValueError("Invalid search arguments")
        query, project, overview, *options = args
        sources = validate_sources(json.loads(options[1])) if len(options) == 2 else None
        return evidence_for_query(database, query, project, overview == "true", options[0] if options else "", sources)
    raise ValueError("Unknown operation")


if __name__ == "__main__":
    # Child CLIs can write raw diagnostics to stderr. Only emit safe categories to the host.
    with os.fdopen(os.dup(2), "w") as report, open(os.devnull, "w") as sink:
        os.dup2(sink.fileno(), 2)
        try:
            print(json.dumps(main(*sys.argv[1:]), ensure_ascii=False))
        except SnapshotUnavailable as exc:
            print(exc, file=report)
            sys.exit(1)
        except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError, KeyError, TypeError):
            print("无法核实知识库来源、读取索引或连接本机检索服务。", file=report)
            sys.exit(1)
