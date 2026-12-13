"""Use the existing dev-brain index contract with a separate app-owned database."""
from array import array
from contextlib import closing
from heapq import nlargest
import json
import os
from pathlib import Path
import re
import subprocess
import sqlite3
import sys

from brainrag import index
from dev_brain_questions import EXCERPT_LIMIT, INTERVIEW_REQUEST, question_excerpt, ranked_questions

from dev_brain_index import (SnapshotUnavailable, allowed, connect_readonly, metadata, mirror_root,
                             preferences, refresh, require_scope, status, verify_source)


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


def restrict_snapshot(connection, prefs):
    # A connection-local view also covers term ranking, interview continuations
    # and homepage injection. The read-only published database is not modified.
    # Raw transcripts require one-shot approval even when the reader explicitly
    # searches the vault. Filter before ranking so copies cannot displace notes.
    transcripts = re.compile(r"^(?:20-Areas/阅读/书籍/[^/]+|10-Projects/[^/]+)/讨论/")
    connection.create_function("note_allowed", 1, lambda path: not transcripts.match(path) and allowed(path, prefs),
                               deterministic=True)
    connection.execute("CREATE TEMP VIEW chunks AS SELECT rowid, * FROM main.chunks WHERE note_allowed(path)")


def scoped_ids(connection, meta, query, project):
    """Apply the same lexical/vector fusion as brainrag, before each top-40 cutoff."""
    if not query.strip() or len(query) > 500:
        raise ValueError("Invalid knowledge-base query")
    prefix = f"10-Projects/{project}/" if project else ""
    words = sorted(set(index.terms(query)))
    ranking = {}
    if words:
        expr = " OR ".join(f'"{term}"' for term in words)
        rows = connection.execute("""
            SELECT c.rowid FROM ft JOIN chunks c ON c.rowid=ft.rowid
            WHERE ft MATCH ? AND substr(c.path,1,length(?))=? ORDER BY bm25(ft,3,1),c.rowid LIMIT 40
        """, (expr, prefix, prefix))
        ranking = {row[0]: 1 / (60 + rank) for rank, row in enumerate(rows, 1)}
    if meta["model_digest"]:
        if index.model_digest() != meta["model_digest"]:
            raise ValueError("Embedding model mismatch")
        vector = index.embed([query])[0]
        rows = connection.execute("SELECT rowid,vector FROM chunks WHERE substr(path,1,length(?))=?", (prefix, prefix))
        scores = ((sum(a * b for a, b in zip(vector, array("f", blob), strict=True)), key) for key, blob in rows)
        for rank, (_, key) in enumerate(nlargest(40, scores), 1):
            ranking[key] = ranking.get(key, 0) + 1 / (60 + rank)
    return [connection.execute("SELECT id FROM chunks WHERE rowid=?", (key,)).fetchone()[0]
            for key in sorted(ranking, key=lambda k: (-ranking[k], k))[:10]]


def evidence_for_query(db, query, project, overview, hint="", sources=None):
    """Return distinct, fixed-version source excerpts for the reader."""
    meta = metadata(db)
    require_scope(db, meta)
    prefs = preferences(db)
    if sources is not None:
        prefs["sources"] = validate_sources(sources)
    overview = overview or bool(re.search(r"项目主页|项目概览|作用和范围|职责|overview|project homepage", hint, re.I))
    project = resolve_scope(db, query, project, hint, overview, prefs if sources is not None else None)
    if INTERVIEW_REQUEST.search(query) or INTERVIEW_REQUEST.search(hint):
        if not query.strip() or len(query) > 500:
            raise ValueError("Invalid knowledge-base query")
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
        ids = scoped_ids(connection, meta, query, project)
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
            if (row is None or not allowed(row["path"], prefs) or
                    row["path"] in seen_paths or not has_evidence(row["body"])):
                continue
            results.append(reading_evidence(row, meta["sha"], 1000))
            seen_paths.add(row["path"])
            if len(results) == 4:
                break
        verify_source(mirror_root(), meta["sha"])
        require_scope(db, meta)
        return results


def export_projects(database):
    # The mobile snapshot is limited to project notes in the existing application index.
    with closing(connect_readonly(database)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        sha = conn.execute("SELECT value FROM meta WHERE key='sha'").fetchone()[0]
        rows = []
        for row in conn.execute("SELECT * FROM chunks WHERE path LIKE '10-Projects/%' ORDER BY path, rowid"):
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
