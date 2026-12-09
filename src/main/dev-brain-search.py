"""Use the existing dev-brain index contract with a separate app-owned database."""
import json
from pathlib import Path
import re
import sqlite3
import sys

from brainrag import index


def has_evidence(body):
    """Ignore chunks that contain only Markdown front matter."""
    metadata = re.match(r"\A---[^\S\n]*\n.*?^---[^\S\n]*(?:\n|\Z)", body, re.M | re.S)
    return bool(body[metadata.end():].strip()) if metadata else bool(body.strip())


def resolve_scope(db, query, project, hint):
    """Resolve explicit project names against real project homepages in the index."""
    with sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True) as conn:
        paths = conn.execute("SELECT DISTINCT path FROM chunks WHERE path LIKE '10-Projects/%'").fetchall()
    known = {}
    for (path,) in paths:
        parts = path.split("/")
        if len(parts) == 3 and parts[2] == parts[1] + ".md":
            known[parts[1].lower()] = parts[1]
    explicit = [
        slug for slug in known
        if re.search(r"(?<![A-Za-z0-9_-])" + re.escape(slug) + r"(?![A-Za-z0-9_-])", hint.lower())
    ]
    if len(explicit) == 1:
        return known[explicit[0]]
    if project.lower() in known:
        return known[project.lower()]
    matches = [
        slug for slug in known
        if re.search(r"(?<![A-Za-z0-9_-])" + re.escape(slug) + r"(?![A-Za-z0-9_-])", query.lower())
    ]
    return known[matches[0]] if len(matches) == 1 else ""


def evidence_for_query(db, query, project, overview, hint=""):
    """Return distinct, fixed-version source excerpts for the reader."""
    project = resolve_scope(db, query, project, hint)
    overview = overview or bool(re.search(r"项目主页|项目概览|作用和范围|职责|overview|project homepage", hint, re.I))
    found = index.search(db, query, limit=10, project=project)
    with index.snapshot(db) as (connection, meta):
        if meta["sha"] != found["sha"]:
            raise ValueError("Index changed. Repeat search.")
        ids = [hit["id"] for hit in found["hits"]]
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
            match = index.evidence(row, meta["sha"], full=True)
            results.append({
                "kind": "project",
                "title": match["heading"] or Path(match["path"]).stem,
                "path": match["path"],
                "locator": match["locator"],
                "url": match["url"],
                "text": match["text"][:1000],
            })
            seen_paths.add(row["path"])
            if len(results) == 4:
                break
        return results


def ensure_current(db):
    """Refresh only the reader's own index if GitHub moved or no index exists."""
    if db.is_file():
        with index.snapshot(db, require_current=False) as (_, meta):
            if meta["current"]:
                return meta
    try:
        index.model_digest()
        hybrid = True
    except (OSError, ValueError):
        hybrid = False
    return index.sync(db, hybrid=hybrid)


operation, path, *args = sys.argv[1:]
database = Path(path)
if operation == "refresh":
    result = ensure_current(database)
elif operation == "export-projects":
    # The mobile snapshot is limited to project notes in the existing application index.
    with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as conn:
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
        result = dict(revision=sha, rows=rows)
else:
    query, project, overview, *hint = args
    result = evidence_for_query(database, query, project, overview == "true", hint[0] if hint else "")
print(json.dumps(result, ensure_ascii=False))
